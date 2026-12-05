# PostgREST との差分 (未実装 / 部分実装) — TODO

最終更新: 2026-12-05
対象: PostgREST v17 系の機能セットとの比較
凡例: ❌ 未実装 / ⚠️ 部分実装（動くが上流と差がある） / — エンジン制約で対応不可

利用者向けの非互換一覧は `README.md` の
「Limits and PostgREST differences」に集約している。この文書は作業メモ。

現状の検証状況: 6 エンジン（PostgreSQL, CockroachDB, MySQL, MariaDB, MSSQL, Oracle）の
live 統合テストは 130/130 green、単体テストは 589 pass / 0 fail。DBMS 別の実測互換性は
`docs/compatibility.md`（`npm run compat:probe` で再生成）。

完了した項目は履歴を残さず削除する。各行は実コードで確認済み。

## 優先度サマリ

| # | 機能 | 状態 | 影響 | 実装規模 | エンジン |
| :-- | :--- | :--: | :--- | :--: | :--- |
| 1 | `Accept: application/vnd.pgrst.plan+json` / `+text`（EXPLAIN 出力） | ❌ | 大 | 中 | PostgreSQL 系のみ可 |
| 2 | OpenAPI の充実（RPC・parameters・requestBody・カラム詳細） | ⚠️ | 中 | 中 | 全 |
| 3 | `openapi-mode`（follow-privileges / ignore-privileges / disabled） | ❌ | 中 | 小 | 全 |
| 4 | 設定オプションの不足（下表） | ❌ | 中 | 小〜中 | 全 |
| 5 | `db-root-spec`（`/` を任意関数の結果に差し替え） | ❌ | 小 | 小 | 全 |
| 6 | `application/geo+json`（PostGIS の GeoJSON 応答） | ❌ | 小 | 小 | PostgreSQL 系のみ可 |
| 7 | `db-prepared-statements`（プリペアド制御） | ❌ | 小 | 小 | 全 |
| 8 | 構造化リクエストログ + ログレベル + logger 注入 | ❌ | 大 | 中 | 全 |
| 9 | ヘルスチェック／readiness エンドポイント | ❌ | 中 | 小 | 全 |
| 10 | スキーマキャッシュの再読込（`NOTIFY` 相当） | ❌ | 中 | 中 | 全 |
| 11 | メトリクス出力（プール・クエリ時間） | ❌ | 小 | 中 | 全 |
| 12 | リクエスト ID / 相関 ID | ❌ | 小 | 小 | 全 |
| 13 | 大きな応答のストリーミング | ❌ | 小 | 大 | 全 |

### 1. メディアタイプ・コンテントネゴシエーション

| 機能 | 状態 | 根拠 | 備考 |
| :--- | :--: | :--- | :--- |
| **`application/vnd.pgrst.plan+json` / `+text`** | ❌ | `decodeMediaType` に分岐なし（`src/http/response.ts:341-360`） | `db-plan-enabled` も無い |
| **`application/geo+json`** | ❌ | ソースに文字列なし | 要 PostGIS |

### 2. RPC（ストアドプロシージャ）

| 機能 | 状態 | 根拠 | 備考 |
| :--- | :--: | :--- | :--- |
| （未実装なし） | — | `Prefer: params=single-object` は実装済み | |

### 3. OpenAPI ドキュメント

| 機能 | 状態 | 根拠 | 備考 |
| :--- | :--: | :--- | :--- |
| **RPC 関数の paths** | ❌ | `buildOpenApi` はテーブルのみ | README 明記 |
| **クエリパラメータ（`select` / `order` / フィルタ）** | ❌ | 同上 | |
| **`requestBody` スキーマ** | ❌ | 同上 | |
| **カラムの `description` / `format` / `enum`** | ❌ | 同上 | README 明記 |
| **`openapi-mode`（3 値）** | ❌ | `openapi?: boolean` のみ（`src/app.ts:120`） | |
| `info.version` | ⚠️ | `src/app.ts:1729` に `0.1.0` 直書き | `package.json` と不一致 |

### 4. 設定オプション（`AnygrestOptions`）

実装済み（参考）: `db-max-rows`→`maxRows`、`db-aggregates-enabled`→`dbAggregates`、
`db-pre-request`→`preRequest`、`db-extra-search-path`→`context.extraSearchPath`、
`server-cors-allowed-origins`→`cors`、`server-timing-enabled`→`serverTiming`、
`jwt-secret`/`jwt-aud`/`jwt-role-claim-key`→`jwt.*`、`db-tx-rollback-all`→`txRollbackAll`、
`db-tx-allow-override`→`txAllowOverride`、`url-use-legacy-target-names`→`urlUseLegacyTargetNames`。
`Accept-Profile` / `Content-Profile` による単一スキーマの交渉と `PGRST106` も実装済み
（`src/http/response.ts:280`）。

| 未対応の PostgREST 設定 | 影響 | 備考 |
| :--- | :--- | :--- |
| `openapi-mode` | 中 | `openapi?: boolean` のみ |
| `db-root-spec` | 小 | `/` を任意関数の結果に差し替えられない |
| `db-prepared-statements` | 小 | プリペアド制御なし |
| `db-hoisted-tx-settings` | 小 | トランザクション外の GUC 指定なし |
| `db-plan-enabled` | 小 | `vnd.pgrst.plan` と対 |
| `app-settings` | 小 | アプリ固有設定を DB に渡せない |
| `jwt-secret-is-base64` | 小 | base64 のまま渡すと HMAC キーが変わる |

### 5. クエリ言語（エンジン別）

✅ の行は削除した。以下は未対応が残るものだけ。エンジン側に等価機能が無いものが
「—」で、README の「Limits and PostgREST differences」に理由を記載済み。

| 機能 | PG | CRDB | MySQL | MariaDB | MSSQL | Oracle | 根拠 / 理由 |
| :--- | :--: | :--: | :--: | :--: | :--: | :--: | :--- |
| `cs` / `cd` / `ov` / `sl` / `sr` / `adj`（配列・範囲） | ✅ | ✅ | — | — | — | — | 配列・範囲型が無い（`src/sql/filters.ts`） |
| `fts` / `plfts`（全文検索） | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ | 索引・解析器が異なり結果が変わる |
| `phfts` / `wfts` / `fts(config)` | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ | CockroachDB も未対応 |
| `(any)` / `(all)` 量化子 | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ | 配列型が無い |

`match` / `imatch` と `set-returning` ルーティンは全エンジンで ✅ なので削除した。

### 6. スキーマ・メタデータ

| 機能 | 状態 | 根拠 / 備考 |
| :--- | :--: | :--- |
| **ビュー経由の外部キー推論** | ⚠️ | カタログ依存。PostgreSQL の単一テーブル越しのみ |
| **カラムコメントの公開** | ❌ | OpenAPI に出ない |

### 7. 運用・可観測性

| 機能 | 状態 | 根拠 / 備考 |
| :--- | :--: | :--- |
| **リクエストログ（構造化ログ）** | ❌ | `console.log`/`console.error` が `src/app.ts:583,1665` と `src/server.ts` にしかない。1 リクエスト = 1 行のアクセスログが無い |
| **ログレベルの制御** | ❌ | `debug?: boolean`（`src/app.ts:171`）の on/off のみ。`error`/`warn`/`info`/`debug` の段階が無い |
| **ログ出力先の差し替え（logger 注入）** | ❌ | 標準出力固定。ファイル・syslog・外部 collector に送れない |
| **リクエスト ID / 相関 ID** | ❌ | ヘッダ（`X-Request-Id`）の受理も生成もしない |
| **接続プール・クエリのメトリクス** | ❌ | プール使用率・クエリ時間が取れない |
| **メトリクス出力（Prometheus 等）** | ❌ | `/metrics` に相当するエンドポイントが無い |
| **ヘルスチェック／readiness** | ❌ | DB 疎通確認用のエンドポイントが無い（ルートは OpenAPI 固定） |
| **スキーマキャッシュの再読込** | ❌ | 起動時 1 回。DB 変更を反映するには再起動が要る |
| **設定ファイル・環境変数の読み込み** | ❌ | コードで渡すのみ |
| **スキーマ載せ替え（`db-schemas` の一時切替・通知）** | ❌ | PostgREST の `NOTIFY pgrst, 'reload schema'` 相当が無い |
| **大きな応答のストリーミング** | ❌ | 全件メモリ展開 |

実装済み（参考）: `Server-Timing` ヘッダ（`src/http/response.ts:248`、`serverTiming`
オプションで on/off）、`debug: true` 時の SQL ログとエラー全文出力（`src/app.ts:290`）。
PostgREST 側の `log-level` / `log-query` / `db-pool` / `db-channel-enabled` に
相当するものは無い。

### 8. その他

| 機能 | 状態 | 備考 |
| :--- | :--: | :--- |
| **同時接続数の上限** | ⚠️ | Knex プール任せで、anygrest 側の制御は無い |
| **タイムアウト / キャンセル** | ⚠️ | `AbortSignal` の伝播はあるが、クエリ自体のタイムアウト設定が無い |

### 9. README の記述ズレ（要修正）

| 箇所 | 現状の記述 | 実際 |
| :--- | :--- | :--- |
| `README.md` 「Limits and PostgREST differences」match/imatch | PostgreSQL と MySQL/MariaDB のみ対応と記載 | 0.4.0 で 6 エンジン全対応 |
