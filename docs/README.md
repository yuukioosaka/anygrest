# anygrest

[![CI](https://github.com/yuukioosaka/anygrest/actions/workflows/ci.yml/badge.svg)](https://github.com/yuukioosaka/anygrest/actions/workflows/ci.yml)

**Turn any SQL database into a PostgREST-compatible REST API — no code generation, no schema files.**

anygrest introspects a SQLite / MySQL / MariaDB / PostgreSQL / CockroachDB / Redshift / MSSQL / Oracle schema at startup and serves the PostgREST query syntax and HTTP semantics, so [`@supabase/postgrest-js`](https://github.com/supabase/postgrest-js) (and any PostgREST client) works against your own database.

- TypeScript, ESM, strict mode · [Knex.js](https://knexjs.org/) for SQL
- No web framework: `createAnygrest()` returns a standards-based `(Request) => Response` handler
- Beyond PostgREST: build-time schema cache, TypeScript hooks and custom routes

```bash
npm install anygrest knex pg   # swap pg for sqlite3 / mysql2 / mssql / oracledb; @hono/node-server is included
```

## Quick example

```ts
import { serve } from '@hono/node-server';
import knex from 'knex';
import { createAnygrest } from 'anygrest';

const anygrest = await createAnygrest(
  { knex: knex({ client: 'pg', connection: process.env.DATABASE_URL }), dialect: 'postgres' },
  { maxRows: 1000, pathPrefix: ['rest', 'v1'] }, // /rest/v1 is where supabase-js looks
);
serve({ fetch: anygrest.fetch, port: 3000 });
```

```bash
curl "http://localhost:3000/rest/v1/posts?select=id,title,users(name)&order=id.asc"
```

```ts
const supabase = createClient('http://localhost:3000', 'unused-anon-key');
const { data } = await supabase.from('posts').select('id, title, users(name)').eq('published', true);
```

## Documentation index

| Area | Documents |
| --- | --- |
| **Start here** | [Getting started](getting-started.md) · [Getting started with Docker](getting-started-docker.md) · [Options](options.md) · [Querying](querying.md) · [Authentication](authentication.md) · [Row-level security](rls.md) · [Hardening](hardening.md) · [Deployment](deployment.md) |
| **Reference** | [Errors](errors.md) · [OpenAPI](openapi.md) · [Compatibility matrix](compatibility.md) · [PostgREST differences](postgrest-differences.md) |
| **anygrest extensions** | [Schema cache snapshots](extensions/schema-cache.md) · [Hooks and custom routes](extensions/hooks.md) |
| **Examples** | [`examples/`](../examples) — one runnable setup per framework |
| **Project** | [CHANGELOG](../CHANGELOG.md) · [CONTRIBUTING](../CONTRIBUTING.md) · [Development records](development/README.md) · [Repository README](../README.md) |

## What it serves

| METHOD | PATH | |
| --- | --- | --- |
| `GET` | `/:table` | Rows as JSON (with `Content-Range`); `Range` pages, `Accept: application/vnd.pgrst.object+json` returns one object |
| `POST` `PATCH` `PUT` `DELETE` | `/:table` | Insert, update, upsert (by primary key), delete; `Prefer: return=representation` returns rows |
| `OPTIONS` | `/:table` | `Allow` from the table's capabilities; CORS preflight for any path |
| `GET|POST` | `/rpc/:name` | Stored procedures |
| `GET` | `/` | OpenAPI (Swagger 2.0) document from the schema cache |

Filters, embeds, aggregates, `Prefer` headers, paging, counts and profiles are the PostgREST syntax — see [querying](querying.md) and the upstream [API reference](https://docs.postgrest.org/en/v17/references/api/tables_views.html). When a request cannot be served, the error codes match PostgREST ([errors](errors.md)).

## Databases

PostgreSQL · CockroachDB · MySQL · MariaDB · MSSQL · Oracle · Amazon Redshift · SQLite — all through Knex (`connectDatabase()` or your own instance). Per-engine features are measured in [compatibility](compatibility.md); role switching and claims storage are in [authentication](authentication.md#engine-role-switch-and-claims-storage).

## How it works

- **Schema cache** — tables, columns, keys and foreign keys are read once and cached; each foreign key gives a forward and a reverse relation, so `select=posts(title)` / `select=users(name)` resolve automatically.
- **No N+1** — embeds are loaded per relation edge per level and stitched in memory.
- **Dialect handling** — `ilike`, `is.true`, `RETURNING` and the rest are translated per engine.
- **Request context** — each request runs in a transaction with the PostgREST variables and the JWT role applied first ([authentication](authentication.md)).

## Project layout

| Path | Contents |
| --- | --- |
| `src/` | `app.ts` (`createAnygrest`), `router.ts`, `hooks.ts`, `errors.ts`, `auth/`, `db/`, `http/`, `query/`, `sql/` |
| `sql/` | Database-side helpers per engine (claims functions, RLS examples) |
| `examples/` | One runnable setup per framework/platform ([deployment](deployment.md)) |
| `docs/` | These guides, plus `development/` for maintainer records |
| `test/` | Unit and integration tests, spec harness |

Developer commands (`npm test`, `npm run dev`, `npm run compat:probe`, …) and CI/release notes are in [CONTRIBUTING](../CONTRIBUTING.md).


---

# ドキュメント構造（設計メモ）

> **状態**: この設計は反映済み。このセクション以降は開発者向けの設計メモです。利用者向け文書は `docs/*.md`、開発者向けは `docs/development/`、
> テスト・CI・リリース手順はリポジトリルートの [CONTRIBUTING.md](../CONTRIBUTING.md) にあります。

このファイルは「利用者向けドキュメント」と「開発・計測向けドキュメント」を分け、
どこに何を書くかを定める設計書です。新しい文書を足すときはまずここの
「文書の割り当て」に従ってください。

## 1. このアプリケーションの位置づけ

anygrest は 「PostgREST 互換の REST API を任意の SQL DB から自動生成する TypeScript ライブラリ」で、
次の 3 つの異なる読者を持つ。

| 読者 | 知りたいこと | 必要な深さ |
| --- | --- | --- |
| **利用者（アプリ開発者）** | どう組み込む、オプションは何がある、クエリはどう書ける、制限は何か | 結論・コード例が中心。内部実装は不要 |
| **上流ウォッチャー（PostgREST / supabase-js 移行者）** | どの機能が動く、どのエンジンで何ができない、PostgREST とどこが違うか | 機能 × エンジン の可否と差分 |
| **開発者（メンテナ）** | 計測方法、spec 実行記録、設計メモ、作業中タスク | 生ログ・ベンチマーク・TODO を含む |

ドキュメントは読者ごとに入口を分ける。利用者は README から入り、必要な章へ進む。
上がるほど「利用者向け」、下がるほど「内部向け」。

## 2. 推奨するドキュメント構造

一般的な OSS ライブラリのドキュメントは、大きく **入口 (README) / チュートリアル /
リファレンス / 比較・互換性 / 内部・開発** の 5 種に分かれる（Diátaxis の 4 象限に
開発資料を足した形）。anygrest はこの構造に合わせる。

```
README.md                       入口: 何か・早く試す・機能概要・リンク集
docs/
  README.md                     ← このファイル（文書の地図とルール）
  getting-started.md            チュートリアル: インストールから最初の API 呼び出しまで
getting-started-docker.md     Docker で anygrest を起動するチュートリアル
  options.md                    リファレンス: AnygrestOptions の全項目
  querying.md                   ガイド: クエリ構文（select / filter / embed / range / prefer）
  authentication.md             ガイド: JWT・ロール・リクエストコンテキスト
  rls.md                        ガイド: エンジン別の行レベルセキュリティ設定例
  extensions/
    schema-cache.md             anygrest 独自: introspection スナップショット
    hooks.md                    anygrest 独自: ライフサイクルフックとカスタムルート
  deployment.md                 ガイド: 各フレームワーク・プラットフォームへの載せ方
  compatibility.md              比較: エンジン別の機能可否（自動生成）
  postgrest-differences.md      比較: PostgREST との差分・未実装・独自機能
  errors.md                     リファレンス: エラーコードとレスポンス形式
  openapi.md                    リファレンス: GET / の OpenAPI ドキュメント
  development/                  内部・開発者向け（利用者には見せない。索引は development/README.md）
    spec-runs/                  PostgREST spec スイートの生ログ（現 docs/spec-runs）
    postgrest-spec-runs.md      上流 spec の実行手順と結果
    cross-spec-results.json     6 エンジン横断テストの結果
    compat-matrix.json          compat プローブの生データ（compatibility.md の元）
    features.md                 実装状況の詳細表（開発用の計測値）
    rpc-handover.md             作業引き継ぎメモ
```

### 各文書の役割

| ファイル | 種別 | 読者 | 内容 |
| --- | --- | --- | --- |
| `README.md` | 入口 | 全員 | 短い目次。概要の 1 段落 + 各 `docs/*.md` へのリンク。本文は `docs/README.md` の冒頭にある |
| `docs/README.md` | 概要 | 全員 | anygrest の概要・Quick example・API 一覧・DB 一覧・仕組み・プロジェクト構成、および文書の設計メモ |
| `docs/getting-started.md` | チュートリアル | 利用者 | インストール → DB 設定 → `createAnygrest` → `fetch` → 最初の SELECT / INSERT。SQLite と PostgreSQL の両例 |
| `docs/options.md` | リファレンス | 利用者 | `AnygrestOptions` 全項目を表形式（既定値・エンジン差・PostgREST 対応設定名）。`schemaCache` / `hooks` / `routes` は要点だけ書いて `extensions/` へリンク |
| `docs/querying.md` | ガイド | 利用者 | `select` / フィルタ演算子 / `and`/`or` / `order` / `limit`/`offset` / `Range` / `count` / embed / `Prefer` ヘッダ。PostgREST との同一性を断言し、差分は差分文書へリンク |
| `docs/authentication.md` | ガイド | 利用者 | JWT の設定、`role` と `db-anon-role`、`db-pre-request`、リクエストコンテキスト（セッション変数）のエンジン別設定 |
| `docs/hardening.md` | ガイド | 利用者 | インターネット公開時の設定チェックリスト（JWT、`readOnly`、`tables`、`cors`、上限、OpenAPI、TLS、既知の制限）と強化済みデプロイ例 |
| `docs/rls.md` | ガイド | 利用者 | エンジン別の行レベルセキュリティ設定例（PostgreSQL・SQL Server・Oracle・MySQL/MariaDB・SQLite・CockroachDB）、書き込み拒否、注意点 |
| `docs/extensions/schema-cache.md` | 独自機能 | 利用者 | `schemaCache` の保存・ロード・`bundled`・複数スキーマ・CI での生成方法 |
| `docs/extensions/hooks.md` | 独自機能 | 利用者 | `hooks` 5 種の実行順・コンテキスト・`hookError`・`routes`・トランザクション上の注意 |
| `docs/deployment.md` | ガイド | 利用者 | Node HTTP / Express / Fastify / Hono / Next.js / Bun / Deno / AWS Lambda / Cloudflare Workers / Vercel の最小コードと `examples/` への対応表 |
| `docs/compatibility.md` | 比較（自動生成） | 移行者・開発者 | `npm run compat:doc` が生成。機能 × 6 エンジンの可否。手で編集しない |
| `docs/postgrest-differences.md` | 比較 | 移行者 | 「動くもの / 動かないもの / 独自機能 / 意図的に違う挙動」の一覧。compatibility.md は事実、こちらは解釈と注意点 |
| `docs/errors.md` | リファレンス | 利用者 | エラーレスポンスの JSON 形状、`code` の意味（PGRST 系・SQLSTATE）、`Proxy-Status`、`client-error-verbosity` |
| `docs/openapi.md` | リファレンス | 利用者 | `GET /` の Swagger 2.0 文書、`openapi-mode`、`db-root-spec`、コメントの詳細度 |
| `docs/development/*` | 開発 | メンテナ | spec ログ、計測 JSON、実装状況表、引き継ぎメモ。**利用者向け文書からはリンクしない**（README の「開発」欄からのみ） |

## 3. 整理前の課題と移行結果

| 整理前のパス | 問題 | 対応結果 |
| --- | --- | --- |
| `README.md`（47KB） | 利用者向けと開発者向けが混在。機能一覧・検証手順・仕組みの説明が長い | 13KB の入口に縮小。概要 / Quick start / 機能一覧 / ドキュメント索引 / データベース / 仕組み / プロジェクト構成 / ライセンス。テスト・CI・リリース手順は `CONTRIBUTING.md` へ |
| `docs/features.md`（27KB、2026-12-12 時点） | 計測値の生表で、利用者向けではない | `docs/development/features.md` へ移動し、冒頭に開発者向けの注記を追加 |
| `docs/rpc-handover.md` | 作業引き継ぎメモ | `docs/development/rpc-handover.md` へ移動 |
| `docs/postgrest-spec-runs.md` | 検証手順。利用者には不要 | `docs/development/` へ移動 |
| `docs/spec-runs/`（40 ファイル・数 MB） | 生ログ | `docs/development/spec-runs/` へ移動（`.gitignore` と `run-spec.ps1` のパスも更新） |
| `docs/cross-spec-results.json` / `compat-matrix.json` | 自動生成の生データ | `docs/development/` へ移動（生成スクリプトの出力先を更新） |
| `docs/compatibility.md` | 利用者にも見せたい比較資料 | `docs/` 直下に残す（README のマトリクスは概要に置換し、本文は compat-doc が再生成） |
| `REQUIREMENTS.md` / `todo.md` | 初期要件と TODO。ルートにあると利用者が混乱 | `docs/development/requirements.md` / `todo.md` へ移動 |
| オプション・クエリ構文・JWT・エラーが README にだけある | 参照しづらい・リンクできない | `docs/options.md` / `querying.md` / `authentication.md` / `errors.md` / `openapi.md` / `deployment.md` へ切り出して README からリンク |

## 4. 書き方のルール

1. **利用者が最初に読むのは README だけ**。README は 10〜15 分で読み切れる量に保ち、
   詳細は必ず `docs/` に置いてリンクする。
2. **リファレンスは表で、ガイドは手順で書く**。オプションやエラーは表（名前・型・既定・説明）、
   導入や使い方はコード例付きの手順。
3. **PostgREST 互換の断言と anygrest 独自機能を明確に分ける**。独自機能には
   「anygrest 拡張（PostgREST にない）」と冒頭に書く。差分一覧は `postgrest-differences.md` に集約。
4. **自動生成文書は手で編集しない**。`compatibility.md` / `compat-matrix.json` /
   `cross-spec-results.json` は生成スクリプト（`compat:probe` → `compat:doc`）だけが書く。
   冒頭に「Generated on YYYY-MM-DD; do not hand-edit」を必須とする。
5. **コード例は動くもの**。`examples/` の実コードと一致させ、バージョンを書く場合は
   `package.json` の現在値（例: 0.8.x）を参照する。
6. **日付と対象コミットを書く**。計測値・実装状況には「いつ・どのコミットで測ったか」を書く。
7. **古い文書は直すか移す**。実装が変わったら同じ PR で該当文書を更新する（CHANGELOG にも1行）。
8. 日本語・英語は **既存の文書の言語を踏襲** する。README は英語、run ログ・開発メモは混在可。

## 5. README の目次（最終形のイメージ）

```
anygrest
├─ 概要（1 段落 + 特徴 3 つ）
├─ Quick start（SQLite で 5 行 / PostgreSQL で 1 ブロック）
├─ クライアントから呼ぶ（supabase-js / fetch の 1 例）
├─ 対応データベース（表 + compatibility.md へリンク）
├─ ドキュメント索引
│   ├─ Getting started → docs/getting-started.md
│   ├─ Options → docs/options.md
│   ├─ Querying → docs/querying.md
│   ├─ Authentication → docs/authentication.md
│   ├─ Extensions: schema cache / hooks → docs/extensions/*
│   ├─ Deployment → docs/deployment.md
│   ├─ Compatibility / PostgREST differences → docs/*
│   └─ Errors / OpenAPI → docs/*
├─ anygrest 独自の機能（3 行）→ docs/extensions/* へ
└─ 開発（コントリビュート・テスト・spec 計測）→ docs/development/*
```

## 6. 移行手順（実施済み）

1. `docs/development/` を作り、`features.md` / `rpc-handover.md` / `postgrest-spec-runs.md` /
   `spec-runs/` / `*.json` / `REQUIREMENTS.md` / `todo.md` を `git mv` で移す。
2. `.gitignore` の `!docs/spec-runs/*.log` と生成スクリプトのパス定数を新パスへ更新する。
3. README から利用者向けの詳細（オプション表・クエリ構文・JWT・エラー・デプロイ・検証手順）を
   各 `docs/*.md` へ切り出し、README には概要と索引だけ残す。
4. `docs/extensions/schema-cache.md` と `docs/extensions/hooks.md` を新規作成（README の現行章を移す）。
5. すべての相対リンクを確認し、README のドキュメント索引から全利用者向け文書へ到達できることを確かめる。
6. 最後にこのファイルの「現状の課題」表を「移行済み」に更新する（または表を削除）。
