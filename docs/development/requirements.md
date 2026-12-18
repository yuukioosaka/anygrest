# Project: anygrest

> 初期要件メモ（開発用）。利用者向けドキュメントはリポジトリルートの [README](../../README.md) から。
PostgREST互換のREST APIをあらゆるSQLデータベース（SQLite, MySQL, PostgreSQL等）から自動生成する、Node.js / TypeScript製の軽量ライブラリを構築してください。

## ゴール
`@supabase/postgrest-js` クライアントがそのまま接続して動作するAPIサーバー/ミドルウェアを実装すること。

## 推奨技術スタック
- **言語**: TypeScript (ESM, Strict mode)
- **Webフレームワーク**: Hono（Web標準Request/Responseベースでフレームワーク非依存にしやすいため）
- **DB抽象化 / クエリビルダ**: Knex.js

## 必須要件（MVP）
1. **スキーマイントロスペクション**:
   - 起動時にDBのメタデータ（テーブル名、カラム、主キー、外部キー制約）を取得してメモリにキャッシュする。
2. **CRUDエンドポイント (`/:table`)**:
   - `GET`: レコード取得（JSON配列返却）
   - `POST`: レコード作成（`Prefer: return=representation` ヘッダ対応）
   - `PATCH`: フィルタ条件に一致するレコードの更新
   - `DELETE`: フィルタ条件に一致するレコードの削除
3. **PostgRESTクエリパーサー**:
   - `select`: カラム指定 (`?select=id,name`) および外部キーを使ったリレーション結合 (`?select=id,posts(title)`)
   - フィルタ演算子: `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `like`, `ilike`, `in`, `is`
   - 論理演算子: `and=(...)`, `or=(...)`
   - 制御系: `order` (`?order=created_at.desc`), `limit`, `offset`
4. **DBMS方言の吸収**:
   - `ilike` のフォールバック（非Postgres環境では `LOWER(col) LIKE LOWER(?)` に変換）
   - `RETURNING` 非対応DB（MySQL等）でのINSERT/UPDATE後の再取得処理
   - リレーション取得はN+1を防ぐため `WHERE fk IN (...)` の一括取得（DataLoader方式）で実装する

## 最初のステップ
まずはプロジェクトのディレクトリ構成案と、コアとなる「クエリパーサーの型定義（AST）」および「Hono + Knexを使った最小構成の `GET /:table` ハンドラ」のコードを生成してください。
