# Postgld：更新 Google Apps Script 部署與測試指南

本指南說明如何把 Postgld 最新的 Apps Script 程式部署到現有 Web App，並逐步驗證同步、版本衝突、操作日誌及現任職位計算。正式部署前，先複製一份 Google 試算表作備份；任何會寫入或清空資料的測試，都應在測試副本進行。

更新現有的版本化部署時，應在「管理部署」中把原部署指向新版本。這樣可以保留原有 Web App URL，前端毋須改用新的部署網址。[1]

## 1. 部署前準備

1. 開啟 Postgld 正在使用的 Google 試算表，選擇「檔案」→「建立副本」，建立具日期或用途標記的備份。確認副本與正式檔案容易區分。
2. 記下目前 Web App 網址。前端應使用 `/exec` 正式網址；不要把 `/dev` 測試網址當作正式網址。
3. 確認你能以擁有者或部署者帳戶編輯 Apps Script 專案，也能編輯該試算表。
4. 確認試算表的「Config」工作表中有 `APP_PASSWORD`。把它當作 API 密碼使用。它與網頁解鎖密碼及管理員密碼是不同設定。
5. 後端已升級至 schema version `3`（Step 2a，additive columns + Links/SyncOps）。Step 3 起日常儲存只有 delta `applyOps`（schema version `3`）；舊式整表 v2 儲存已被 GAS 拒絕（`V2_SAVE_RETIRED`），整表快照只剩管理員還原 `restoreSnapshot`。寫入時會附上讀取時取得的 `baseRevision`。正式保存前，前端必須先成功讀取雲端版本。
6. 記下目前 `Config` 工作表內的 `WORKBOOK_REVISION` 值；若該列尚未建立，第一次讀取時程式會初始化設定列。不要手動把版本值改回較小數字。

建議同時準備一個獨立測試試算表和測試用 Apps Script 專案。若測試 Apps Script 綁定到複製出來的試算表，請先確認程式使用的是該測試試算表，而不是正式試算表。

## 2. 把最新程式碼放入綁定專案

1. 從 Postgld repository 的 `main` 分支取得 `google_app_script.txt`（小寫，Step 1a 起的唯一 canonical GAS 原始檔）。檔案是完整 Apps Script 原始碼，不要連同 Markdown 程式碼圍欄一起複製。**切勿部署 `archive/Google-App-Script.txt`**：那是已淘汰的舊版，呼叫了未定義的 `normaliseEffectiveDate`，canonical 保存會在伺服器端出錯；它只保留作歷史參考。
2. 在目標 Google 試算表選擇「擴充功能」→「Apps Script」。從試算表內開啟專案，可避免把 Web App 綁到錯誤的工作簿。
3. 在 Apps Script 編輯器先複製現有程式碼，存作離線備份；也可以先記下目前部署使用的版本號，方便回復程式版本。
4. 開啟主要 `.gs` 檔，將內容更新為 `google_app_script.txt` 的完整程式碼，再按「儲存專案」。若專案有多個 `.gs` 檔，先確認沒有重複的 `doGet`、`doPost` 或同名函式，否則執行結果可能不確定。
5. 確認編輯器沒有顯示語法錯誤。不要在正式工作簿手動執行 `doPost`，也不要用測試資料直接呼叫正式環境的寫入函式。

程式會保留既有 Config 值，並在缺少時新增 `WORKBOOK_REVISION`、`SUPERSESSION_LINKS` 和 `MOVEMENT_SUPERSESSION_LINKS`。不要刪除或重建 Config 工作表來「重設」同步版本。Config 由伺服器管理：前端不會、亦不應寫入 Config 工作表，伺服器會拒絕這類 payload；canonical GET 亦不再回傳 Config 內容。

部署新版本後，在 Apps Script 編輯器**手動執行一次 `setup()`**（先在測試工作簿做）：它會強制檢查 master sheets、套用全部格式（欄寬、隱藏技術欄、凍結、篩選、條件格式 — 這些自 Step 1a 起不在每次保存時重做），並安裝每 5 分鐘執行 `regenerateReadableSheetsIfDirty` 的時間觸發器。首次執行可能要求額外授權（觸發器管理），以部署者帳戶批准即可。日常保存只會把衍生頁標記為待更新（`READABLES_DIRTY`），由觸發器在 5 分鐘內重新產生；以 `mode=full` 讀取時若衍生頁待更新，會先即時重新產生才回傳，所以不會讀到舊衍生資料。

## 3. 更新原有 Web App 部署

Google Apps Script 的版本化部署會指向固定版本；只儲存程式碼不會自動更新正式 Web App。Google 官方建議建立新版本，再編輯原部署以使用新版本。[1]

1. 在 Apps Script 編輯器右上角按「部署」→「管理部署」。
2. 在部署清單中選取 Postgld 正在使用的 Web App 部署，確認其部署 ID 或網址與原本 `/exec` 網址相同。
3. 按「編輯」圖示。
4. 在「版本」選單選「新版本」。在部署說明填入容易追查的文字，例如 `Postgld sync revision and conflict safeguards dca91fc`。
5. 設定「執行身分」為「我」。這會讓程式以部署者權限讀寫其綁定的試算表。這是 Postgld 目前程式預期的執行方式。[2]
6. 設定「誰可以存取」為「所有人」。如果 Google Workspace 管理政策不提供這個選項，先向管理員確認；不要自行改用另一種權限設定後，就假設前端匿名請求仍能同步。
7. 按「部署」。如首次部署或權限範圍改變，依 Google 畫面完成授權。授權帳戶必須對目標試算表有編輯權限。
8. 部署完成後，檢查 Web App `/exec` 網址。更新原部署時，通常沿用相同 URL；若你建立了新的部署，才需把新 `/exec` 網址更新到前端設定。[1]
9. 不要把包含密碼的測試網址、Apps Script 授權畫面或敏感資料截圖貼到公開位置。Postgld 的 GET 請求會把 API 密碼放在 `pwd` 查詢參數中，因此不要分享完整請求網址。

Google 的 `/dev` 測試部署會執行最近儲存的程式碼，而且只供有專案編輯權限的人測試。它不是正式部署網址，也不應代替 `/exec`。[2]

## 4. 先做唯讀連線檢查

1. 在瀏覽器開啟不含密碼的 ping 網址：

   ```text
   https://script.google.com/macros/s/部署ID/exec?ping=1
   ```

2. 預期會收到 JSON，內有 `"success":true`、`"ping":"ok"`、`"schemaVersion":3` 和 `"version":"3.3-step3"`（Step 3）。這只確認 Web App 能回應，不足以證明它已讀取正確試算表。
3. 開啟 Postgld 前端，以管理員模式進入設定。將 `Config` 中的 `APP_PASSWORD` 輸入「Apps Script API 密碼」，按「儲存 API 密碼」。不要用 Page Lock 或 Admin 密碼代替。
4. 在「Google Sheets 自動同步」欄位貼上 `/exec` 網址，按「儲存連結」，再按「診斷連結」。成功訊息代表前端取得可解析的 JSON 回應；接著仍要用「立即同步」確認正式 canonical 資料與 revision。
5. 如果診斷訊息的工作表行數顯示 `NaN`，以連線成功與下一步同步結果為準。現有診斷畫面會把 revision 和 supersession metadata 一併計入回應物件，行數提示未必是有效的工作表列數。

第一次 GET/POST 時程式會檢查或建立 master sheets 和 Config 預設列，之後以 Script Properties 旗標（`SETUP_DONE_SCHEMA_2`）跳過重複檢查，GET 變為唯讀。因此第一次驗收應先使用備份或測試工作簿；如手動刪除了工作表，執行 `setup()` 重新檢查。

## 5. 驗證初次讀取與本機／雲端衝突

1. 先確認目前瀏覽器本機資料有備份，尤其是尚未同步的新增或修改。`立即同步` 會讀取雲端快照；當本機和雲端內容不同時，系統會顯示差異提示，不會自行覆蓋任何一邊。
2. 按「立即同步」，等待狀態顯示完成。畫面應顯示雲端紀錄數及 revision。`mode=canonical` 讀取會包含 `Movements`、`Notices`、`Colleagues`、`Posts` 和 supersession links。
3. 如果出現「同步衝突」提示，先比較本機與雲端紀錄及 metadata。你可以直接按頂部「儲存」，或按提示中的「以本機版本立即儲存」；系統會讀取最新雲端 revision，再以本機完整快照保存，不必先另外處理衝突。
4. 這項手動保存會整批更新雲端 master sheets，並非逐筆合併。雲端獨有紀錄或 metadata 可能被移除。只有在你明確按下保存並確認本機版本應取代雲端後才使用；背景自動同步不會繞過衝突自行覆蓋。
5. 「採用雲端版本」會以雲端快照取代本機資料，也會清掉雲端已清空的本機 metadata。若尚未確認應採用哪一方，先匯出或複製兩邊資料，再於測試工作簿驗證。

## 6. 在測試工作簿驗證正常保存

不要以正式工作簿測試會清空或整批覆寫資料的行為。前端送出的 canonical payload 是 master sheets 快照。自 Step 1a 起有大量刪除保護：把非空工作表清空、或令資料列跌至現有 80% 以下且減少超過 10 列的保存，會被伺服器以 `MASS_DELETE_BLOCKED` 拒絕（不寫入任何資料）；確實要大量刪除時，payload 須明確附上 `allowMassDelete:true`。

1. 在測試工作簿的前端測試環境先按「立即同步」，取得目前 revision。
2. 透過正常管理員操作新增一筆清楚標記為測試的紀錄，或修改一項可安全還原的測試資料。保存前先確認沒有阻斷級驗證錯誤。
3. 按「儲存至 Sheets」。預期成功回應包含新的 `revision`，其數字較保存前增加 `1`；`Config` 的 `WORKBOOK_REVISION` 應一致增加。
4. 檢查 `Movements`、`Notices`、`Colleagues`、`Posts` 的欄位標題與資料列。衍生頁（`Current View`、`Future Movements`、`Notice Review`、`Department Summary`、`Exceptions`）自 Step 1a 起延遲重新產生：保存回應會帶 `readablesDirty:true`，5 分鐘觸發器或下一次 `mode=full` 讀取時才更新；驗收時可等觸發器、在編輯器執行 `regenerateReadableSheetsIfDirty()`，或以 `mode=full` 讀取一次。
5. 檢查 `Audit Log` 是否新增一次同步事件。由前端送出的事件會寫入 `Client Event ID` 欄；同一個事件 ID 不應重複新增。
6. 再按一次「立即同步」，確認剛才的紀錄和 metadata 能從雲端讀回，且畫面狀態仍是已同步。

不要手動編輯衍生頁來修正資料。`Movements`、`Notices`、`Colleagues`、`Posts` 等 master sheets 才是資料來源；衍生頁會在下次同步時重新計算。

## 7. 用兩個工作階段驗證版本衝突

此項測試只在測試工作簿執行，因為其中一條處理路徑會整批取代雲端 master data。

1. 用兩個不同瀏覽器個人檔案或兩部裝置，開啟同一個測試前端。兩邊都按「立即同步」，確認兩邊顯示相同 revision，例如 `N`。
2. 在工作階段 A 做一項測試變更並保存。確認雲端 revision 變成 `N+1`。
3. 在工作階段 B 做不同變更，仍使用原本讀取的 revision `N` 按保存。
4. 預期 Apps Script 回應 `success:false`、`code:"REVISION_CONFLICT"` 和最新的 `currentRevision`。這次過時寫入不應修改工作表。
5. 前端會重新讀取雲端快照並顯示衝突提示。先按「採用雲端版本」測試安全更新路徑，確認工作階段 B 重新載入 A 的版本。
6. 在另一份可丟棄的測試工作簿重做衝突，再明確按頂部「儲存」或「以本機版本立即儲存」。前端應以取得的最新 revision 重試一次，成功後 revision 增加 `1`。雲端內容會變成本機完整快照，並非逐筆合併。
7. 確認一般背景自動同步在版本衝突時只顯示提示，不會重試或覆蓋雲端；只有明確的手動保存按鈕會採用本機完整快照。若重新讀取後雲端又前進，前端最多重試一次，之後會停下並保留衝突提示。
8. 在測試工作簿中另外確認：缺少 `baseRevision` 時會回應 `REVISION_REQUIRED`；提交中的 revision 格式無效時會回應 `INVALID_BASE_REVISION`。兩種情況都不應寫入資料。

如果保存請求回應 `LOCK_TIMEOUT`，表示另一個寫入暫時持有 Apps Script 鎖。等待片刻再重新讀取雲端，確認最新 revision 後重試，不要連續重送同一份舊 payload。

## 8. 驗證現任職位規則

在測試工作簿建立有清楚測試名稱的資料，使用不同有效日期逐項檢查「現任編制總覽」。切換「截至日期」欄位，確認歷史狀態會跟隨所選日期變化。

- **無薪假**：只有無薪假紀錄，沒有調往其他職位的生效調動時，原實任職位仍顯示由原持有人持有。無薪假本身不應把該職位改成懸空。
- **借調**：由借出日期起，目的地職位顯示借調同事為持有人，直至後續調動更改目的地職位的持有人。日期早於借出日的快照不應顯示該次借調。
- **後續調動**：加入一筆生效日期較後的任命或調動後，該職位應在新日期起顯示新持有人。
- **未生效的未來調動**：截至日期早於其生效日時，不應改變現任持有人；到達生效日後才納入快照。
- **取消或取代**：已取消或被取代的調動不得改變現任持有人。
- **重疊任期**：若另一人被安排到同一實任職位，但沒有記錄前任有效離任，應出現 C07 阻斷級驗證問題，並阻止保存，直到資料被修正。
- **明確轉任**：若前任先有有效離任或轉出，後任在離任後生效，重疊警告應消失。

完成測試後，從測試工作簿移除測試紀錄並再同步一次，或直接封存並刪除測試副本。不要把測試紀錄留在正式工作簿。

## 9. 常見錯誤與處理方式

- **「密碼錯誤」**：確認前端「Apps Script API 密碼」與試算表 `Config` 中的 `APP_PASSWORD` 完全相同。Page Lock 和 Admin 密碼不適用於 API。
- **`REVISION_REQUIRED`**：先按「立即同步」讀取雲端 revision，再保存。舊前端或自訂 POST 工具若沒有送 `baseRevision`，必須更新後才能寫入。
- **`REVISION_CONFLICT`**：雲端已經前進到新 revision。明確按「儲存」會讀取最新 revision，並以本機完整快照重試一次；這會取代雲端快照，不會逐筆合併。背景自動同步不會自動重試。若要保留雲端資料，按「採用雲端版本」。
- **`INVALID_BASE_REVISION`**：revision 必須是非負整數。重新按「立即同步」後再保存。
- **`LOCK_TIMEOUT`**：等候其他寫入完成，重新讀取 revision 後再試。
- **`MASS_DELETE_BLOCKED`**：保存會令某工作表資料列大量減少（清空非空表，或跌至 80% 以下且減少超過 10 列），伺服器未寫入任何資料。先確認本機資料是否完整（例如未同步就保存、匯入了不完整檔案）；確實要刪才以 `allowMassDelete:true` 重送。
- **`operationId` 重送**：payload 可附穩定 `operationId`；同一 ID 重送（例如回應遺失後重試）會回傳已儲存的結果（`duplicate:true`、原 revision），不會重複寫入。已處理 ID 記錄在自動建立的 `ProcessedBatches` 工作表。
- **Schema version mismatch**：確認 Apps Script 與前端都使用 Postgld 最新程式碼。此版要求 schema version `2`。
- **HTTP 401／403、權限或登入頁**：確認部署存取設定為「所有人」，並確認 Web App 執行身分為部署者本人。企業 Workspace 可能由管理員限制公開部署。
- **找不到試算表或回傳空資料**：從正確試算表的「擴充功能」→「Apps Script」開啟專案，檢查專案是否綁定正確工作簿，再以 `/exec` 測試。
- **C07 阻止保存**：先查同一職位的前任與後任日期，補齊真實離任紀錄或修正錯誤資料。不要只為了通過保存而把警告標記忽略。
- **狀態長時間停在讀取或保存中**：檢查 Apps Script「執行作業」中的錯誤紀錄、Google 帳戶授權，以及試算表是否可由部署者編輯。重新部署後再用 `ping=1` 與前端診斷逐層測試。

## 10. 回復上一個 Apps Script 版本

1. 開啟 Apps Script「部署」→「管理部署」。
2. 編輯 Postgld Web App 部署，將「版本」改回上一個已知正常的版本，再按「部署」。版本化部署可以重新指向之前的程式版本。[1]
3. 用同一個 `/exec` 網址重做 ping、前端診斷及唯讀同步檢查。
4. 程式版本回復只會還原 Apps Script 程式碼，不會自動復原已被寫入的試算表資料。若資料被覆蓋，請以事前建立的 Google 試算表副本或 Drive 版本紀錄復原資料。

## Step 2a（schema v3）部署與驗證

Step 2a 只改 GAS（`google_app_script.txt` v3.0-step2a），前端不用改：

1. 先在測試工作簿部署：貼上新 GAS，執行一次 `setup()` 並批准授權。`setup()` 會跑 additive、idempotent 的 schema v3 migration（重跑安全）：每個 master 尾部加上 `Version/UpdatedBy/DeletedAt/LastOpId`（Colleagues 另加 `ImageFileId/ImageThumbFileId/ImageHash/ImageVersion`），現有紀錄 `Version` 回填 `1`，新建 `Links`/`SyncOps` 工作表，supersession links 由 Config maps 遷入 `Links`（Config 資料保留），`SCHEMA_VERSION` 更新為 `3`。即使忘記跑 `setup()`，第一次 GET/POST 也會自動 migration，但仍建議先跑 `setup()` 確認無誤。
2. 更新 Web App 部署至新版本（保留同一 `/exec` URL），然後用瀏覽器逐一檢查（`<exec>` 換成你的網址，`pwd` 用 `APP_PASSWORD`）：
   - `<exec>?ping=1` → `version: "3.0-step2a"`、`schemaVersion: 3`
   - `<exec>?pwd=...&mode=revision` → `{revision, counts, snapshotHash}`
   - `<exec>?pwd=...&mode=snapshot` → masters + `Links`，Colleagues 相片欄為空（只有 `ImageHash`），無 Config、無 readable sheets
   - `<exec>?pwd=...&mode=changes&since=0` → SyncOps feed；`since` 太舊或大過目前 revision 會回 `RESYNC_REQUIRED`
3. 用現有前端（Step 1b）照常同步 + 保存一次：應成功，revision +1，`SyncOps` 多一行 `Kind=snapshot`，master 的 v3 欄位（例如 `Version`）不被 v2 保存清走，新紀錄 `Version=1`。
4. 確認 readable sheets 在 5 分鐘 trigger 或 `mode=full` GET 後更新。
5. 回復方式：把部署指回上一版本即可；v3 欄位與 `Links`/`SyncOps` 留在工作簿不會影響舊版 GAS（舊版只讀寫 v2 欄位範圍，但注意舊版保存會清除 v3 欄位內容——回復後如再升級，`Version` 會重新回填 `1`）。

注意：workbook revision 以 Script Properties 為權威、Config 為鏡像；不要再手改 Config 的 `WORKBOOK_REVISION` 期望它生效。

## Step 2b（delta applyOps）部署與驗證

Step 2b 同時改 GAS（`google_app_script.txt` v3.1-step2b，新增 `POST action=applyOps`）與前端（`app.js`/`sync-utils.js`/`index.html`/`login-bootstrap.js`，cache-bust `2b-20261214`；另含 validation 顯示對齊修復，見下）。部署次序（當時）：**先 GAS、後前端**（當時新前端對舊 GAS 會自動 fallback 到 v2 完整快照保存；Step 3 起 fallback 已移除，次序改為先前端、後 GAS，見文末 Step 3 一節）。

1. 測試工作簿先行：備份後貼上新 GAS，更新 Web App 部署至新版本（同一 `/exec` URL）。`?ping=1` 應回 `version: "3.1-step2b"`。不用跑 `setup()`（schema 不變；`ProcessedBatches` 會自動加 `Result Json` 欄）。
2. 前端推上 GitHub Pages 後 hard refresh。保存狀態列應顯示「delta：N 項改動」；改一條 remark 的上載應遠小於以往全 workbook（測試量度：單 op payload <2 KB）。
3. 衝突行為：兩個人改不同紀錄，兩邊都應成功（partial apply）；改同一紀錄，後存者會見到逐項衝突清單（原本/本機/雲端值、雲端修改者），逐項選「採用雲端」或「保留本機」，其餘改動已上載、不受影響。不再有任何自動覆蓋。
4. 刪除變 tombstone（`DeletedAt` 有值、行保留）；canonical/snapshot GET 不再回傳已刪除紀錄。注意：舊前端（v2 保存）若在刪除後保存，tombstone 行會被 v2 全表寫入清走——過渡期請盡快更新所有裝置前端。
5. 載入：前端先查 `mode=revision`，無改變不下載；本機乾淨時用 `mode=changes` feed 套用改動（相片改動或 `RESYNC_REQUIRED` 時自動全量同步，相片本體不會被 snapshot 清走）。
6. Validation 對齊修復：驗證結果改以 movementId/穩定 record key 對應紀錄，cache 過期時 lookup 前先重驗。驗證：SO/HKO → Retirement、PN 2/2022 那行不應再顯示「Missing PN No.」；C07 overlapping tenure 訊息應只出現在相關 post 的紀錄上，人名/post 與該行吻合。
7. 回復：GAS 部署指回上一版本 + 前端 revert 即可；已套用的 delta 改動是正常資料寫入，不受回復影響。（當時 v2 `syncWorkbook` 保存仍保留；Step 3 起已停用，見文末。）

## 完成驗收清單

- [ ] 正式 Web App 使用 `/exec`，並部署到新 Apps Script 版本。
- [ ] Web App 以部署者身分執行，前端可在既定存取政策下連線。
- [ ] `ping=1` 回應成功，前端「診斷連結」可取得 JSON。
- [ ] 「立即同步」能讀回 canonical data 和 revision。
- [ ] 測試保存會增加 revision，並更新 master sheets 與衍生頁。
- [ ] 過時 revision 會回應 `REVISION_CONFLICT`，且不會先覆蓋雲端。
- [ ] 審計事件有 `Client Event ID`，重送不會重複新增同一事件。
- [ ] 無薪假、借調、取消／取代、未來調動和重疊任期的現任結果符合預期。
- [ ] 測試工作簿與正式工作簿清楚分開，正式資料有可用備份。

## 官方文件

部署版本與編輯現有部署的步驟依據 Google Apps Script 官方「Create and manage deployments」。Web App 權限、`/exec` 與 `/dev` 的差異，依據官方「Web Apps」。[1] [2]

[1]: https://developers.google.com/apps-script/concepts/deployments "Create and manage deployments"
[2]: https://developers.google.com/apps-script/guides/web "Web Apps"

## Step 2c — Photo Drive migration

- Paste new `google_app_script.txt`, run `setup()` once: it creates/ensures Drive folder `PostgldPhotos` (id in Script Properties). First run needs Drive scope authorisation — approve it; if denied, setup still completes and photo actions return `IMAGE_DRIVE_ERROR` until authorised.
- Deploy new Web App version (same /exec URL). Ping should report `3.2-step2c`.
- Migrate in batches: frontend Settings → 「遷移相片到 Drive」 (20 per batch, loops with progress), or run `migratePhotosToDrive(20)` in the Apps Script editor repeatedly until `remaining: 0`. Each person: Drive full+thumb written and read-back verified BEFORE legacy `Image Data 1..8` chunks are cleared; a failed person is left untouched and reported.
- Thumb initially equals full copy for migrated photos; new uploads generate a ≤160px thumb in the browser. GAS cannot resize images server-side.
- Rollback: pointing deployment back to pre-2c GAS keeps working for unmigrated people, but migrated photos exist only in Drive — old GAS/frontend cannot display them (chunks cleared). Do not roll back after migration unless you first restore chunks from backup. Keep the dated workbook backup until migration is verified.
- Drive quota: photos count against the script owner's Drive storage.

## Step 3 — v2 整表儲存停用（restore-only）+ 假衝突 banner 修復

Step 3 同時改 GAS（`google_app_script.txt` v3.3-step3）與前端（`app.js`/`sync-utils.js`/`index.html`/`login-bootstrap.js`，cache-bust `3-20261214`）。

### 行為改變

- **日常儲存只有 delta**（`POST action=applyOps`）。前端不再有 v2 fallback：無同步基線、diff 有不支援部分、或 GAS 太舊不支援 `applyOps` 時，儲存會明確報錯並且**什麼都不寫**，不會靜默整表覆蓋。
- **GAS 拒絕 plain v2 儲存**：`action=syncWorkbook` / `action=overwrite` 回 `{success:false, code:"V2_SAVE_RETIRED"}`，提示更新前端。舊裝置按儲存會見到清楚錯誤，資料不會被寫入或清除。
- **整表快照只剩管理員還原**：`POST action=restoreSnapshot` + `confirm:"RESTORE"` + 最新 `baseRevision`（過時回 `REVISION_CONFLICT`）。前端入口：設定選單「以本機快照還原雲端（管理員）」，或衝突提示的「以本機版本還原雲端（管理員）」；兩者都先顯示本機/雲端差異數目，再要求輸入 `RESTORE`；若某工作表會觸發大量刪除 guard（跌至 0，或跌穿 80% 且少 >10 行），還要另行確認才會送 `allowMassDelete:true`。還原會：revision +1、`SyncOps` 加一行 `Kind=snapshot`（其他裝置下次同步自動全量 resync）、寫 audit log、每行已存在紀錄 `Version+1` 並 stamp `UpdatedBy/LastOpId`（還原前的 `baseVersion` 之後會衝突，不會靜默套用在還原後資料上）。`operationId`/`batchId` 重送是 idempotent。
- **還原的相片/tombstone 語意**（重要）：
  - Drive 相片欄位（`ImageFileId/ImageThumbFileId/ImageHash/ImageVersion`）永遠不取自 payload，按 Person ID 保留。還原 payload 相片欄空白**不會**刪除 Drive 相片；與已遷移相片相同的舊 chunks 會被丟棄、不會復活；chunks 與現有 `ImageHash` 不同則視為刻意換相片：保留 chunks、清除 stale fileIds（Drive 檔案變成無引用孤兒，不會被刪除）、`ImageVersion+1`。要刪相片請在前端刪該人物相片，不要靠還原空白欄。
  - payload 內有的行 = 存活（`DeletedAt` 清除，tombstone 復活）；被還原工作表內缺席的行會被實體移除（連 tombstone 一起）；payload 沒有的工作表不受影響。Supersession links 隨 payload 更新，移除的 edge 變 tombstone。
  - 還原永遠全表重寫（不做 unchanged hash-skip），所以手改過工作表的內容也會被還原覆蓋。
- **假衝突 banner 修復**：fingerprint/diff 改為 content-only——`Version`/`ImageVersion` token、Drive 相片 identity、衍生欄位（validation 狀態、notice 狀態、post holder/since）不再算差異；相片只比「有/無」。修復前：本機 meta 過時/為零（重新載入、快照儲存、相片遷移後）對雲端 `Version=1` + Drive ID，會令全部紀錄顯示「兩邊不同」即使 revision 與筆數相同。修復後同步/採用雲端/遷移後再檢查必為零差異；真正內容改動仍會顯示差異。雲端 revision 與本分頁基線相同時，本機差異視為未上載編輯，不再彈衝突 banner。注意：第一次升級後舊 `v2:` fingerprint 基線不可比，若雲端同時有新版本而本機內容與雲端不同，仍可能彈一次 banner——無本機編輯時選「採用雲端」即可，**不要按還原/覆蓋**。

### Kill-switch（緊急回復舊裝置）

若某裝置無法更新前端、又必須用舊式整表儲存：在 Apps Script 編輯器執行 `enableV2SaveTemporarily()`（或在 Script Properties 設 `ALLOW_V2_SAVE=true`），plain v2 儲存暫時恢復（回應帶 `deprecated:true, v2SaveAllowedByKillSwitch:true`）。用完立即執行 `disableV2Save()`。警告：kill-switch 開啟期間的 v2 儲存會清走 tombstone 行、保留舊 `Version`（不 bump），payload 帶不同相片 chunks 時會令 Drive 相片變孤兒——只作短期緊急用途，期間避免其他裝置同時編輯。

### 部署次序（重要）

**先前端、後 GAS**，與 Step 2b 相反，理由：

1. 新前端對舊 GAS（2c）完全兼容：delta 儲存照常（`applyOps` 自 2b 已有），假衝突修復即時生效；只有管理員還原按鈕會因舊 GAS 不支援 `restoreSnapshot` 而明確報錯（不寫任何資料）。
2. 舊前端對新 GAS：日常 delta 儲存照常，但任何觸發 v2 fallback 的儲存（無基線/不支援 diff/衝突覆蓋）會被 `V2_SAVE_RETIRED` 拒絕——這正是停用目的，但應先讓所有裝置更新前端，避免使用者在未更新裝置上儲存失敗。
3. 所以：先推前端（GitHub Pages）→ 所有裝置 hard refresh 確認 cache-bust `3-20261214`、banner 不再誤彈、delta 儲存正常 → 再部署 GAS v3.3-step3（同一 `/exec` URL，`?ping=1` 回 `3.3-step3`；不用跑 `setup()`，schema 不變）→ 在測試工作簿驗證還原與 kill-switch（見 step3 TEST-CHECKLIST）。

回復：GAS 指回 2c 版本即恢復 v2 儲存接受（前端仍 delta-only，不受影響）；前端 revert 會帶回 v2 fallback 與假衝突 banner，不建議。**Drive 相片警告**：相片遷移後不要回復到 pre-2c GAS/前端——已遷移相片只在 Drive，舊版看不到（chunks 已清除）；回復 GAS 版本本身不會刪 Drive 檔案，但舊版儲存可能以空白/舊 chunks 覆蓋相片欄。

### 驗證（測試工作簿）

見 `step3/TEST-CHECKLIST.md`：delta 儲存、舊前端 v2 儲存被拒、還原（無 confirm 被拒/有 confirm 套用/大量刪除 guard/Drive 相片保留）、kill-switch 開關、banner 零差異。
