# 跨代理事件交接驗收清單

本文件是可重用的驗收清單，供跨代理（例如 Grok Bot 例行觸發、GitHub webhook、Issue / PR 留言交接）在接手、開工、完成與審查時逐項核對。

- 文件性質：作業檢查表，**不是**已完成的獨立驗證報告。
- 本輪任務識別：`GROK-E2E-002`（僅作為本清單的撰寫情境；不代表交接流程已通過）。
- 基準：`main` @ `1dbb5059e9f130658c5411faedc1270791e4d372`。
- **禁止**把本清單、作者自述、或單次成功跑通，寫成自主交接流程已 **PASS**。未經獨立複驗前，總結只能是 `NOT RUN`、`INCOMPLETE` 或 `FAIL`。

閱讀時請分開兩欄：

| 標記 | 意義 |
| --- | --- |
| **已核實事實** | 來自下列官方公開文件，或本倉庫公開原始碼中可直接讀到的規則。 |
| **未核實假設** | 合理的作業建議，但本輪沒有對正式環境做獨立實測，不得當成已證實行為。 |

---

## 官方公開來源

1. GitHub Docs — Best practices for using webhooks  
   https://docs.github.com/en/webhooks/using-webhooks/best-practices-for-using-webhooks
2. Grok Docs — Routine triggers  
   https://docs.grok.com/grok-bot/routine-triggers

補充（同屬公開官方文件，用來核對標頭與例行作業邊界；仍不是本流程的獨立驗證）：

3. GitHub Docs — Validating webhook deliveries  
   https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries
4. GitHub Docs — Webhook events and payloads  
   https://docs.github.com/en/webhooks/webhook-events-and-payloads
5. Grok Docs — Skills and routines  
   https://docs.grok.com/grok-bot/skills-routines-and-automations

本清單**不包含**任何 webhook 密鑰、Bearer key、token、帳號密碼、私人信箱或其他憑證。驗收時只記錄「是否已設定／是否通過核對」，不抄錄密文。

---

## 0. 使用前總則

- [ ] 先核對事件來源與識別碼，再做任何寫入、派工或回報。
- [ ] 每個階段只承認該階段自己的證據；後一階段不得由前一階段自動推論。
- [ ] 同一事件重送、重放、逾時重試，都先走去重，再決定是否執行。
- [ ] 成本、次數、時間或權限任一停止條件成立，立即停止並留下失敗紀錄。
- [ ] 證據不足時標 `UNKNOWN` / `NOT RUN`，不補寫成成功。
- [ ] 作者、執行代理、審查代理三者角色分開；同一 GitHub 登入帳號不能單獨證明「獨立代理身分」。

**未核實假設：** 各代理產品的內部佇列、租約與重試實作細節，本清單無法從公開文件完整還原。驗收時以可觀察的外部證據為準。

---

## 1. 身份與事件來源 / ID 核對

### 1.1 已核實事實（官方）

GitHub webhook 最佳實務寫明：

- 只訂閱真正需要的事件，減少伺服器負擔。
- 用 webhook secret 驗證投遞來自 GitHub 且未被竄改；不要把 API key 或其他憑證放進 payload URL。
- 使用 HTTPS，並保持 SSL 驗證開啟。
- 可用 `GET /meta` 取得 GitHub webhook 來源 IP，並定期更新允許清單。
- 處理前先檢查事件類型與 action：事件類型看 `X-GitHub-Event`，action 看 payload 頂層 `action`。
- 用 `X-GitHub-Delivery` 確認每次投遞可被識別；該標頭可用來防範重放。若要求 redelivery，`X-GitHub-Delivery` 會與原始投遞相同。

GitHub 驗證投遞文件寫明：

- 若 webhook 設了 secret，請求會帶 `X-Hub-Signature-256`（HMAC-SHA256）。應以 secret 與原始 payload 重算後，用常數時間比較核對。
- 未設定 secret 時，不會出現 `X-Hub-Signature-256`。
- secret 應安全存放，不可寫進程式碼或推上倉庫。

GitHub webhook events and payloads 寫明：

- `X-GitHub-Event`：觸發此次投遞的事件名稱。
- `X-GitHub-Delivery`：用來識別該事件的全域唯一 GUID。
- `X-Hub-Signature-256`：以 SHA-256 與 secret 計算的 HMAC。

Grok Routine triggers 寫明：

- 觸發條件決定例行何時執行：排程，或應用程式中發生的事件。應打開例行的 When to run，用文字核對實際觸發條件。
- GitHub 觸發可因 PR 開啟／更新／合併／關閉、審查請求／核准／要求修改、留言、審查討論串解決或重開、Issue 指派、CI 通過或失敗而啟動。
- GitHub 觸發可依倉庫、單一 PR、或指定使用者縮小範圍。更新與留言需要單一 PR 或指定使用者；CI 需要單一 PR 或單一分枝。
- 觸發只對**新活動**生效，不會回溯觸發建立前的舊事件。
- 例行會在**任一**觸發條件成立時執行。應把觸發條件收窄，避免在忙碌頻道對每則訊息都執行並消耗用量。
- Webhook 觸發：對例行 URL 送 HTTP POST，並帶 `Authorization: Bearer <key>`。回應 `200` 只表示例行**接受請求**（已開始一次 run，除非有縮小條件且請求不符）；**不表示 run 已完成**。其他回應表示沒有開始 run。
- 超過每小時上限時，run 會以 `Automation run rate limit exceeded` 失敗，且**不會自動重試**。

### 1.2 驗收核對項

對每一次交接，記錄並核對：

- [ ] **來源系統**：GitHub webhook / Grok GitHub trigger / Grok webhook / 人工 Issue 留言 / 其他。來源不明則停止。
- [ ] **倉庫與物件**：`owner/repo`、Issue 或 PR 編號、分枝名，與任務指定範圍一致。
- [ ] **事件類型**：`X-GitHub-Event`（或 Grok When to run 所顯示的觸發種類）符合預期。
- [ ] **action / 狀態**：例如 `opened`、`created`、`synchronize`；不符則忽略，不開工。
- [ ] **投遞 ID**：保存 `X-GitHub-Delivery`（若走 GitHub webhook）。redelivery 必須對上同一 Delivery ID。
- [ ] **任務 ID**：`task_id` 與派工原文一致，不接受近似字串或事後改寫。
- [ ] **一次性 nonce / 回合 ID**：與該次派工相同；過期或舊 nonce 一律拒絕。
- [ ] **方向**：`sender` / `receiver` 與派工相反（回覆方 → 派工方）。自己回給自己視為無效。
- [ ] **作者與關聯**：記錄 GitHub `user.login` 與 `author_association`。僅有顯示名稱不夠。
- [ ] **代理身分**：若多個代理共用同一 GitHub 帳號，只能記「平台帳號相符」，不能記「獨立代理已驗證」。
- [ ] **簽章**：若接收端是自建 webhook，核對 `X-Hub-Signature-256`；失敗則拒絕，不進入業務處理。
- [ ] **Grok 觸發範圍**：When to run 的倉庫／PR／使用者過濾與任務一致；過寬則先收窄再驗收。
- [ ] **時間窗**：事件時間不早於派工時間（允許文件化的時鐘偏差）；過舊事件不開工。

### 1.3 未核實假設

- Grok GitHub 觸發在產品內部是否保存並暴露 `X-GitHub-Delivery`，公開 Routine triggers 頁沒有寫明。驗收時若看不到 Delivery ID，應改核對 PR/Issue 編號、留言 ID、事件時間與 head SHA，並把 Delivery ID 標 `NOT RUN`。
- 本倉庫 `ai-relay/v1` 的 `task_id` + `nonce` + 反向 sender/receiver 規則，是本專案公開程式中的本地協議，**不是** GitHub 或 Grok 官方標準。跨倉庫重用本清單時，必須改核對該倉庫自己的協議欄位。
- 「Grok Bot 已連上 GitHub」不能推論「每一次事件都已通過簽章與範圍核對」。

---

## 2. ACK / START / DONE / REVIEW 的區別

四個階段必須分開記錄。任一階段缺少自己的證據，後續階段不得開始，也不得把前一階段改寫成後一階段。

| 階段 | 意思 | 最低可接受證據 | 明確不能代表 |
| --- | --- | --- | --- |
| **ACK** | 接收方確認收到**這一次**派工 | 含正確 `task_id`、nonce、反向 sender/receiver 的接收回覆；時間不早於派工 | 已開工、已完成、已審查、已合併 |
| **START** | 接收方已開始業務工作 | ACK 之後的開工證據，例如目標分枝、範圍、產物路徑或 commit SHA | 僅 ACK、僅讀取 Issue、僅 webhook `200`、僅例行 run 已啟動 |
| **DONE** | 執行方宣告業務工作完成，並交出可核對產物 | 完成回報、變更檔案清單、head SHA、測試或檢查輸出 | 審查通過、可合併、正式環境已驗證 |
| **REVIEW** | **另一角色**依證據獨立判定 | 審查者身分、對同一 SHA / 同一產物的逐項結論 | 執行方自評 PASS、作者留言、運輸層送達回條 |

### 2.1 已核實事實

- Grok webhook：`200` 只表示請求被接受、run 已開始（或因過濾未開始）；完成與否要看 Bot 對話中的結果。這對應「運輸／觸發已接受」，**不是**業務 DONE，更不是 REVIEW。
- Grok Skills and routines：測試跑會做真實工作；應檢查是否使用目前輸入、輸出格式、每項動作是否有來源或稽核軌跡、是否停在預定核准點、失敗狀態是否明確。
- 本倉庫公開 `src/data/relayLifecycle.js` 的本地規則（僅描述本專案，不上升為官方標準）：
  - 未 ACK 的開放任務維持等待接收，不得標成執行中。
  - 僅 ACK 只進入已接收，不得標成執行中。
  - START 需要可核對的業務開工證據（分枝 / 範圍 / 產物參照 / commit SHA）。
  - `TRANSPORT_DONE` 不得冒充 ACK、業務 START 或業務完成。
  - 作者交付不得計為獨立審查 PASS。

### 2.2 驗收核對項

- [ ] ACK 發生在 START 之前；沒有 ACK 不得出現 START。
- [ ] START 含至少一項可核對開工證據；只有「已讀取」「已排隊」「HTTP 200」不算 START。
- [ ] DONE 指向**完整** head SHA 與實際變更清單；短 SHA 不能當最終基準。
- [ ] DONE 之後狀態是「待審查」，不是 PASS。
- [ ] REVIEW 由非執行方作出，且審查的是 DONE 所宣告的同一 SHA。
- [ ] 若 head SHA 在審查期間前進，舊 SHA 的 REVIEW 作廢，必須重審新 SHA。
- [ ] 合併、關閉 PR、部署，都不屬於 ACK / START / DONE / REVIEW 的替代證據。本清單預設這些動作需要另外的人工核准。

### 2.3 未核實假設

- 不同代理產品可能用不同字串（`ACKED`、`STARTED`、`completed`、`Succeeded`）。字串相似不能自動對上本表；必須對照該次回合的協議定義。
- Grok 手機 Run history 的 `Running` / `Succeeded` / `Failed` 是例行執行狀態，**未核實**其等同業務 DONE 或獨立 REVIEW。
- 本輪 `GROK-E2E-002` 若只完成文件新增與開 PR，最多能支持「有一份待審產物」，**不能**支持自主交接流程 PASS。

---

## 3. 原子去重 / 租約與重放風險

### 3.1 已核實事實

- GitHub：`X-GitHub-Delivery` 可用來確認投遞可識別，以降低重放風險。重放攻擊的定義是攔截後再次送出同一投遞。
- GitHub：要求 redelivery 時，`X-GitHub-Delivery` 與原始投遞相同。因此「同一 Delivery ID 再次出現」可能是官方重送，不一定是新事件。
- GitHub：伺服器應在 10 秒內回 2XX，否則 GitHub 視為投遞失敗。建議先快速回應，再非同步處理，以免阻塞後續投遞。
- GitHub：伺服器恢復後，應重送錯過的 webhook。
- Grok：觸發只處理新活動；超過每小時上限的 run 失敗且不自動重試，需自行重跑或重送 webhook。
- Grok Skills and routines：重試應盡可能做成 idempotent（冪等）。

### 3.2 風險說明

| 風險 | 可能後果 | 驗收時要看到的控制 |
| --- | --- | --- |
| 同一 Delivery ID 重送 | 同一任務被執行兩次 | 以 Delivery ID（或等價事件 ID）做原子「首次寫入才執行」 |
| 不同 Delivery ID、同一業務事件 | 例如留言觸發 + PR 更新觸發各跑一次 | 以 `task_id` + nonce + 物件 ID 做第二層去重 |
| 處理超過 10 秒才回應 | GitHub 判定失敗並可能重送 | 先 ACK 運輸層，業務處理非同步且冪等 |
| 兩個 worker 同時搶同一任務 | 雙重寫入、互相覆蓋 | 租約（lease）+ 持有者 ID + 到期時間；寫入前核對仍持有租約 |
| 租約過期後舊 worker 繼續寫 | 過期執行者覆蓋新結果 | fencing token / 世代號；舊世代寫入一律拒絕 |
| 失敗後盲目重試 | 重複留言、重複 PR、重複扣用量 | 先查已完成證據；已 DONE 則只補證據，不再重做副作用 |
| 把 redelivery 當新任務 | 重複開工 | Delivery ID 相同 → 走重放路徑，不發新 nonce |

### 3.3 驗收核對項

- [ ] 去重鍵至少包含：來源事件 ID（若有）以及 `task_id` + nonce。
- [ ] 「檢查未處理」與「標記已處理」是同一原子步驟；不能先檢查、後標記、中間被插入第二次執行。
- [ ] 同一 nonce 的第二次 ACK / START / DONE 只增加重複計數，不覆蓋第一次有效紀錄。
- [ ] 租約有持有者、取得時間、到期時間；到期後舊持有者不能再提交 DONE。
- [ ] 重放測試：同一事件送兩次，外部副作用（新分枝、新 PR、新留言）仍只有一次。
- [ ] 官方 redelivery 與攻擊重放都走同一去重路徑。
- [ ] 去重儲存若遺失，系統應失敗關閉（停止並告警），而不是當成全新事件全部重跑。

### 3.4 未核實假設

- 本倉庫 `scripts/dynamic_dispatch_lease_lab.py` 是**本機** SQLite 租約實驗，腳本自己寫明不是正式跨平台派工。其通過**不能**證明正式 Grok / GitHub 交接已具備原子去重。
- Grok 例行是否對同一 GitHub 事件做跨 run 去重，公開 Routine triggers 頁沒有給出可核對的 Delivery ID 去重保證。此項在未實測前標 `NOT RUN`。
- 「例行失敗不自動重試」只適用於文件所寫的每小時上限情境；其他失敗是否重試，需以當次 Run history 為準，不能預設。

---

## 4. 成本停止條件

### 4.1 已核實事實

Grok Routine triggers 公開上限包括：

- 每個 Bot 最多 50 個 routines
- 每個 routine 保留 20 筆 run records
- 排程間隔至少 5 分鐘
- 每個 routine 最多 8 個 triggers
- 所有 routines 合計每小時 300 次 run
- 單一 routine 每小時 200 次 run
- 超過每小時上限：失敗訊息 `Automation run rate limit exceeded`，且不重試

Grok Skills and routines 寫明：

- 每次 run 都會消耗用量。
- 過密排程、過短間隔、或對忙碌頻道的 Slack 觸發，可能很快耗盡用量。
- 應收窄觸發、放寬不必要的排程；不需要的 routine 應暫停。
- Test 也會消耗用量，因為它會做真實工作。
- 長時間離開後，產品可能詢問是否繼續執行 routine，無回應則可能暫停。

GitHub webhook 最佳實務寫明：只訂閱最少必要事件，避免無用處理。

### 4.2 必須預先寫下的停止條件

交接開始前，任務單應寫明下列上限；任一成立即停止，不得「再試一次看看」：

- [ ] **次數上限**：同一 `task_id` 的自動重試次數（建議含首次，寫死數字）。
- [ ] **時間上限**：ACK 逾時、START 逾時、整段任務牆鐘上限。
- [ ] **用量上限**：本任務允許的 routine run 次數；接近每小時 200 / 300 上限時停止。
- [ ] **範圍上限**：只允許指定倉庫、指定分枝、指定檔案；越界立即停止。
- [ ] **寫入上限**：禁止合併、禁止改 `main`、禁止改設定／密鑰／workflow／Pages，除非任務明文授權。
- [ ] **費用上限**：不新增付費服務、不新增排程、不提高方案。
- [ ] **證據上限**：連續兩次拿不到來源資料，停止並回報失敗，不改用舊快取冒充新結果。
- [ ] **人工閘門**：發送、購買、刪除、發布、改正式系統，預設需要核准；未核准即停止。

### 4.3 停止後的正確動作

- [ ] 留下停止原因、已消耗次數、最後成功階段（ACK / START / DONE 的哪一步）。
- [ ] 不把停止寫成 DONE，更不寫成 PASS。
- [ ] 不自動開新 nonce 重派，除非任務規則允許且舊租約已失效。
- [ ] 若因 rate limit 停止，依官方說明：該次不會自動重試；需人工決定是否重跑。

### 4.4 未核實假設

- 各帳號實際剩餘用量、方案名稱、帳單數字屬帳戶資訊，本清單不記錄。驗收只核對「是否設了上限、是否在上限處停下」。
- 「暫停 routine 後是否立即不再被 webhook 喚醒」需以當次產品介面為準，本輪未獨立實測。

---

## 5. 失敗安全處理

### 5.1 已核實事實

- GitHub：簽章驗證失敗、事件類型不符、10 秒內未成功回應，都不應繼續當正常業務處理。
- GitHub：secret 未設定時沒有 `X-Hub-Signature-256`；此時不能假裝已驗證來源。
- Grok webhook：非 `200` 表示沒有開始 run；應檢查例行是否暫停、key 是否為目前值、是否超過每小時上限。
- Grok：來源資料不可用時，應回報失敗，而不是改用舊資料（Skills and routines 的範例要求）。
- Grok：失敗狀態應明確；部分完成應說明回報位置。
- 本倉庫公開規則：未知保持未知；不相容舊格式不得預設為 PASS。

### 5.2 失敗分類與預設處置

| 失敗 | 預設處置 | 禁止 |
| --- | --- | --- |
| 來源或簽章無法核對 | 拒絕，不 ACK 業務、不開工 | 降級成「先做再補驗證」 |
| `task_id` / nonce / 方向不符 | 拒絕該回覆，保留原任務狀態 | 用最近一則留言覆寫 |
| 只有運輸成功（HTTP 200、已讀取） | 維持等待 ACK 或等待 START | 標成執行中或完成 |
| ACK 逾時 | 標逾期未接收；舊 nonce 作廢 | 沿用舊 nonce 重派 |
| START 後中斷 | 標失敗或不明，保留已產生副作用清單 | 假設已回滾 |
| DONE 但 SHA / 檔案對不上 | FAIL | 改審查範圍去遷就產物 |
| 審查者與執行者無法區分 | REVIEW = `NOT RUN` | 作者自評 PASS |
| 去重儲存不可用 | 失敗關閉，停止自動執行 | 關閉去重後繼續跑 |
| 成本或權限停止條件成立 | 立即停止並記錄 | 靜默重試到成功為止 |
| 部分完成 | 列出已做／未做，狀態保持未完成 | 四捨五入成 DONE |

### 5.3 驗收核對項

- [ ] 失敗路徑有明確狀態名稱，且與成功路徑分開。
- [ ] 失敗不會刪除已存在的有效 ACK / START 證據。
- [ ] 失敗不會擴大權限（不會改為可寫 `main`、不會改為可合併）。
- [ ] 錯誤訊息不含密鑰、token、完整 Authorization 標頭。
- [ ] 需要人工接手時，指出卡在哪一階段、缺哪一項證據。
- [ ] 獨立複驗尚未執行時，總結寫 `NOT RUN`，不寫 PASS。

### 5.4 未核實假設

- 各代理在失敗後是否自動留言、自動重開 run，取決於當時 routine 設定，不能從本清單推論。
- 「失敗關閉」在正式多代理環境是否已實作，本輪未做獨立故障注入，故該項預設 `NOT RUN`。

---

## 6. 實際證據格式

每一階段只接受可复查的原始證據。轉述、摘要、截圖口述，都不能取代下列欄位。

### 6.1 建議紀錄格式（純文字或 JSON 皆可）

```text
handoff_id: <本次交接唯一 ID>
task_id: <任務 ID>
nonce: <本次派工 nonce；過期則整筆作廢>
protocol_or_trigger: <例如 ai-relay/v1 或 grok-github-pr-opened>
source:
  system: <github-webhook | grok-routine | github-comment | other>
  repo: <owner/repo>
  object: <issue/pr number or branch>
  event: <X-GitHub-Event 或 When to run 文字>
  action: <payload action 或等價狀態>
  delivery_id: <X-GitHub-Delivery 或 NOT AVAILABLE>
  signature_checked: <yes | no | not-applicable>
  observed_at_utc: <ISO-8601>
actors:
  dispatcher: <角色，不含帳密>
  receiver: <角色>
  reviewer: <角色或 NOT ASSIGNED>
  github_login_recorded: <yes/no；不在此寫私人聯絡方式>
  independent_agent_identity: <verified | shared-account-only | unknown>
stage:
  ack: <present/absent + 證據連結或留言 ID + UTC>
  start: <present/absent + branch/scope/artifact/commit + UTC>
  done: <present/absent + full head SHA + files changed + UTC>
  review: <PASS | FAIL | NOT RUN | INCOMPLETE>
dedupe:
  first_seen_delivery_or_event: <id>
  duplicate_count: <n>
  lease_holder: <id 或 NOT RUN>
  lease_expires_at_utc: <time 或 NOT RUN>
cost_stop:
  retries_used: <n / max>
  runs_used: <n / max>
  stopped: <yes/no>
  stop_reason: <none 或原因>
result:
  files_changed: <path + additions/deletions>
  head_sha: <40 字元>
  base_sha: <40 字元>
  main_unchanged: <yes/no + 核對當下的 main SHA>
  independent_verification: <NOT RUN | 複驗者與時間>
notes:
  verified_facts: <條列>
  unverified_assumptions: <條列>
  secrets_redacted: <yes>
```

### 6.2 最低證據清單

- [ ] 來源 URL 或官方文件段落（本清單第「官方公開來源」）。
- [ ] 事件 ID：Delivery ID、留言 ID、PR 編號、或 Grok run 時間；缺哪項就標缺哪項。
- [ ] 完整 40 字元 `base` SHA 與 `head` SHA。
- [ ] `git diff --stat` 或等價的檔案增刪清單。
- [ ] ACK / START / DONE / REVIEW 各自的時間與連結；缺席就寫 absent。
- [ ] 去重：至少一次「重送同一事件」的觀察，或明確標 `NOT RUN`。
- [ ] 成本：實際 run 次數或明確標 `NOT RUN`。
- [ ] 失敗演練：至少一項失敗關閉觀察，或明確標 `NOT RUN`。
- [ ] 獨立複驗欄：未做就寫 `NOT RUN`。

### 6.3 不合格證據

- 只有「應該已經觸發」「Bot 說完成了」。
- 只有短 SHA、只有分支名、沒有檔案清單。
- 把 HTTP `200`、例行 `Succeeded`、或 PR 已開啟，直接寫成 REVIEW PASS。
- 把本清單存在，當成流程已驗證。
- 證據中出現密鑰、Bearer key、cookie、私人帳號資料。

---

## 7. 本輪自我判定（撰寫當下）

| 項目 | 判定 | 說明 |
| --- | --- | --- |
| 清單六大主題是否寫入本文件 | 文件層級可核對 | 只證明文件存在，不證明線上流程有效 |
| GitHub webhook 最佳實務是否已引用 | 已引用公開 URL | 引用 ≠ 已對正式 webhook 做簽章與重放實測 |
| Grok routine triggers 是否已引用 | 已引用公開 URL | 引用 ≠ 已對正式 routine 做觸發與限額實測 |
| 自主跨代理交接流程 | **NOT RUN** | 未經獨立複驗，不得標 PASS |
| `GROK-E2E-002` 是否可合併 | 否 | 本任務要求開 PR 且請勿合併 |

獨立複驗者應在新的紀錄中填寫第 6 節格式，並重新核對當時的 `main` SHA。若 `main` 已不是本文件所記基準，舊結論不得直接沿用。
