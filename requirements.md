# 要件定義書 — X連携型 音声スペースアプリ「Space」

> 本ドキュメントは、リポジトリ全体のソースコードを解析し、実装から逆算して抽出した要件をまとめたものです。
> 対象コミット時点のコード（`app/`, `prisma/`, 各設定ファイル）に基づき、現在の実装を反映しています。

---

## 1. プロダクト概要

X（旧Twitter）アカウント連携を前提とした、リアルタイム音声配信・チャットの「スペース（Space）」アプリケーション。
Twitter Spaces / Clubhouse に類似した音声ルーム機能を、LiveKit を用いて自前サーバー上で提供する。

- **ホスト**（`/admin` で発行された登録トークンで登録したユーザー）がスペース（音声ルーム）を作成・運営する。
- **ゲスト**は X アカウントで認証してスペースに参加し、音声・チャット・リアクションで交流する。
- 入室制御として「フォロー限定」「承認制」「一覧公開ON/OFF」「申請受付ON/OFF」などのアクセス制御を備える。
- PWA としてインストール可能で、Web Push により「フォロー中ホストの公開スペース開始」を通知する。

### 主要ユースケース
1. サーバー管理者が `/admin` で登録トークンを発行し、ホスト候補が X 連携＋トークン入力でアカウントを作成し、スペースを立てる。
2. ゲストが共有 URL から X 認証してスペースに入室し、音声/チャット/リアクションで参加する。
3. ホストが参加リクエストの承認・拒否・強制退出・スペース終了を管理する。
4. 視聴者がホストを「通知フォロー」し、そのホストが公開スペースを開くとプッシュ通知を受け取る。

---

## 2. 技術スタック

| 分類 | 採用技術 |
|------|----------|
| フレームワーク | React Router v8（SSR有効 / `ssr: true`、`@react-router/dev` のファイルベース `RouteConfig`） |
| 言語 | TypeScript 5.9 / React 19 |
| スタイリング | Tailwind CSS v4（Viteプラグイン） |
| ビルド | Vite 8 |
| リアルタイム音声/データ | LiveKit（`livekit-client`, `@livekit/components-react`, `livekit-server-sdk`） |
| ノイズ抑制 | `@livekit/krisp-noise-filter`（依存に含む） |
| プッシュ通知 | Web Push（`web-push`, VAPID）＋ Service Worker |
| PWA | Web App Manifest ＋ Service Worker（`public/sw.js`） |
| DB | PostgreSQL 17 |
| ORM | Prisma v7（`@prisma/adapter-pg` + `pg` プールを利用、生成先 `generated/prisma`） |
| 認証 | X（Twitter）OAuth 2.0（PKCE, S256） |
| セッション | Cookie セッション（`createCookieSessionStorage`） |
| ログ基盤 | OpenSearch 2.18（システム/操作/アクセスの3ジャンルを集約。§6.8） |
| 実行/配布 | Node 22 / Docker（tini + 独自 Express サーバー `server.js`、起動時に `prisma migrate deploy`） |

---

## 3. 認証・アカウント要件

### 3.1 X（Twitter）OAuth 2.0 連携（`auth.twitter.tsx`）
- 認可フローは **OAuth 2.0 + PKCE（code_challenge_method=S256）** を使用。認可エンドポイントは `https://twitter.com/i/oauth2/authorize`。
- 要求スコープ: `users.read tweet.read follows.read`。
- CSRF対策として `state`（ランダム16バイト）をセッション（`oauth_state`）に保存し、コールバックで一致検証する。`code_verifier`（32バイト base64url）は `oauth_code_verifier` に保存。
- `?redirectTo=` が付いていれば `auth_redirect_to` に保存する。

### 3.2 コールバック処理（`auth.twitter.callback.tsx`）
- `code`・`state` の存在、`state === oauth_state`、`code_verifier` の存在を検証（不一致で 400）。
- トークン交換は Basic 認証（`client_id:client_secret` を base64）で `https://api.twitter.com/2/oauth2/token` に POST。
- ユーザー情報は `/2/users/me?user.fields=profile_image_url` で取得し、`xUser`（`xId`, `username`, `name`, `profileImageUrl`）と `accessToken` をセッションに保存する（`accessToken` は「フォロー一覧同期」で再利用）。
- `redirectTo = auth_redirect_to || "/spaces"`。

#### ログイン後の分岐ロジック（重要仕様）
1. **既存ホスト**（DBに `xId` が存在）: プロフィール情報を最新化して更新し、`userId` をセッションに設定 → `redirectTo` へ。
2. **新規ユーザー かつ 個別スペースへ入室しようとしている**（`redirectTo` が `/^\/spaces\/.+/` にマッチ）: 登録画面をスキップし、ゲストとしてそのスペースへ直行（`userId` 未設定）。
3. **新規ユーザー かつ 一覧/ログインから流入**: ホスト候補とみなし `/auth/verify-admin` へ誘導。

### 3.3 ホストアカウント登録（トークン方式 ＋ メール確認による自己登録）
> ホスト登録には2経路がある（併存）。どちらも X 連携（`xUser` セッション）が前提。
> - **(a) メール確認による自己登録**（管理者コード不要）: `/auth/verify-admin` でメールアドレスを入力 → 確認メールのリンクを開くと登録確定。
> - **(b) 使い捨て登録トークン**: `/admin` で管理者が発行したコードを入力。
>
> `SERVER_ADMIN_PASSWORD` は**管理ダッシュボード（`/admin`）へのログイン専用**であり、ホストアカウント作成には使わない。

#### 3.3.1 メール確認による自己登録（新規）
- `app/utils/email-verification.server.ts`（`registration.server.ts` と同型の原子的単回消費）:
  - `isValidEmail(raw)`: trim + lowercase + 形式チェック（正規化して返す／無効は null）。
  - `createEmailVerification(xUser, email, agreed)`: 未同意なら `not_agreed`（§3.6）。保留中の X プロフィール（xId/username/name/profileImageUrl）＋email を `EmailVerification` に保存し 256bit トークンを返す（有効期限60分）。同一 xId の直近1時間の発行数でレート制限（上限3）。**別ブラウザで開いても成立するようスナップショットを DB に保持**。
  - `consumeEmailVerification(token)`: `updateMany(usedAt:null, expiresAt>now)` で単回消費 → `User` を email 付きで作成。email の一意制約違反は `email_taken`（本人がリンクを開いたときのみ提示＝列挙攻撃を防ぐ）。既に同 xId がホストならトークン非消費でログイン。
- 確認メール送信は `app/utils/mail.server.ts`（nodemailer）。接続情報は DB の `SmtpConfig`（§3.3.3）から遅延読込し、**未設定なら no-op**。
- **確定ルート**: `auth.verify-admin.tsx`（`intent="email-register"`＝送信、成功で「送信しました」表示）／`auth.verify-email.tsx`（loader が `token` を消費し `userId` をセット → `/spaces`。失敗時のみエラーカード描画）。

#### 3.3.2 トークン方式

- 登録トークンの実体は `app/utils/registration.server.ts`：
  - `createRegistrationToken(ttlMs)`: `XXXX-XXXX-XXXX-XXXX` 形式（16桁HEX）のコードを生成し、`expiresAt = now + ttlMs`（`null` なら無期限）で1件作成。
  - `validateRegistrationToken(rawToken)`: 未使用（`usedAt: null`）かつ未失効（`expiresAt` が `null` または未来）の行を返す。
  - `consumeRegistrationToken(rawToken, xUser, agreedTermsVersion?)`:
    - 同 `xId` が既に登録済みなら **トークンを消費せず** 既存ユーザーを返す（`alreadyRegistered`）。
    - `updateMany`（`usedAt: null` + 未失効）で**原子的に単回使用**を担保し、`usedAt`/`usedByXId` を記録。
    - その後 `User` を作成。作成失敗時はトークンを未使用へロールバック。
- **確定ルート**:
  - `auth.verify-admin.tsx`: `intent="admin"` でフォームの `code` を `consumeRegistrationToken` に渡し、成功時に `userId` をセッションへ設定。`intent="guest"` でゲストとして目的URLへ進む選択肢も提供。
  - `signup.complete.tsx`: `xUser` セッションを前提に `code` を `consumeRegistrationToken` に渡し、成功で `xUser` を破棄し `userId` を設定 → `/spaces`。

#### 3.3.3 SMTP 設定（管理画面・DB保存）
- `/admin/smtp`（`admin.smtp.tsx`、管理者ガード）で SMTP 接続情報（host/port/secure/username/password/from）を編集。単一行 `SmtpConfig`（id="singleton"）に upsert。
- **パスワードは `app/utils/crypto.server.ts` の AES-256-GCM（`SESSION_SECRET` 由来鍵）で暗号化して保存**。クライアントへは返さない（設定済みは `hasPassword` フラグとマスク表示）。空欄保存時は既存値を維持。
- Gmail はアプリパスワードで `smtp.gmail.com:587/STARTTLS`（`secure:false`）に接続（プリセットボタンあり）。テスト送信ボタンで疎通確認。
- ⚠️ `SESSION_SECRET` を変更すると保存済みパスワードは復号不能になり再入力が必要。
- 監査イベント: `auth.email.request` / `auth.register`(`detail.via:"email"`) / `admin.smtp.save` / `admin.smtp.test`、`logSystem` の `mail.send.failed`。

### 3.4 管理ダッシュボード（`/admin`）
- `SERVER_ADMIN_PASSWORD` と照合してログイン（`isAdmin`/`adminId` をセッションに保持）。
- `generate-token`: TTL（`1h`/`24h`/`7d`/`30d`、既定 24h）を選んで登録トークンを発行。
- `delete-token`: トークン削除。
- 発行済みトークンを `active`/`used`/`expired` に分類表示。
- `admin-logout`: 管理者セッションのみ破棄。
- **登録ユーザー一覧**（読み取り専用）: 全ホストアカウントを登録日の新しい順に表示する。各行はアイコン・表示名・`@username`・X ID・メールアドレス（トークン登録なら「メール登録なし」）・登録日時・スペース数（開催中の件数を併記）・𝕏フォロー最終同期・**規約同意の版と日時**（§3.6。記録がなければ「規約同意の記録なし」と警告色で表示）。
  - スペース数は N+1 を避け、`db.space.groupBy({ by: ["userId"] })` を全体用・開催中用の2本にまとめて集計する（稼働中の部屋の参加者数と同じ方針）。
  - 各行の「ログ」リンクは `/admin/logs?account=<username>` へ遷移し、監査ログのアカウント絞り込み（§6.8）に直結する。
  - 各行から**凍結／凍結解除／削除**を実行できる（§3.7）。凍結は理由（任意）を `usePrompt` のモーダルで入力してから送信する。

### 3.5 セッション/ログアウト（`session.server.ts` / `auth.signout.tsx`）
- Cookie 名: `__x_space_session`、`httpOnly`、`sameSite=lax`、`path=/`、本番時 `secure=true`。
- 署名鍵は `SESSION_SECRET`（未設定時はハードコードのデフォルト値へフォールバック）。
- 主なセッションキー: `oauth_state`, `oauth_code_verifier`, `auth_redirect_to`, `xUser`, `accessToken`, `userId`, `isAdmin`, `adminId`。
- ログアウト（`auth.signout.tsx`）は **POST のみ** で `destroySession` を行い `/spaces` へ。GET は一覧へ退避（破棄しない）。

### 3.6 利用規約・プライバシーポリシーと同意取得

- 本文は `app/content/legal.ts` が単一の真実（`TERMS` / `PRIVACY` / `LEGAL_VERSION` / `OPERATOR`）。`/terms`・`/privacy` は `LegalDocumentView`（`app/components/legal-document.tsx`）で描画するだけで、本文を二重に持たない。
- **改定したら `LEGAL_VERSION` を更新する。** ユーザーが同意した版は `User.agreedTermsVersion` に記録され、「いつ・どの版に同意したか」の立証根拠になる。
- `OPERATOR`（氏名・住所・連絡先・管轄裁判所）が未設定（`{{TODO...}}`）のときは、`/terms`・`/privacy` に警告バナーを表示する（個人情報保護法32条の記載義務漏れの検知）。
- **同意はホストアカウントを作成する全経路で必須**。UI は `LegalConsentCheckbox`（`app/components/legal-consent.tsx`、`name="agreeTerms"`）。チェックボックスはクライアント側で外せるため、**サーバー側でも必ず検証する**:
  - トークン方式 … `consumeTokenAndLogin({ agreed })` が未同意なら `reason:"not_agreed"` を返す（`/auth/verify-admin` と `/signup/complete` の両方をここで担保）。監査ログは `auth.register` / `outcome:"denied"` / `message:"terms_not_agreed"`。
  - メール方式 … `createEmailVerification(xUser, email, agreed)` が未同意なら `error:"not_agreed"`。監査ログは `auth.email.request` / `denied`。
- メール方式は **User の作成が確認リンク到達時（別ブラウザの可能性あり）** のため、同意は `EmailVerification.agreedTermsVersion / agreedAt` に預け、`consumeEmailVerification` が User へそのまま引き継ぐ（＝同意日時はリンククリック時ではなくフォーム送信時）。
- ゲスト（ホスト登録しない参加者）は「本サービスの利用をもって同意」とし、`LegalFooter` を `/`（ランディング）と `/spaces` に置いて常時到達できるようにする。
- **入室前告知**（`spaces.$id.tsx` の「準備完了」オーバーレイ）: ゲストは登録時の同意チェックを通らないため、音声を聞き始める前に全参加者へ要点を提示する。文言は `PRE_JOIN_NOTICE`（`app/content/legal.ts`）が単一の真実で、①記録（録音・録画・スクリーンショット・自動文字起こし等）の全面禁止、②運営者が確認のため入室する場合があること、③「音声を聞く」の押下をもって同意とみなす旨＋規約・ポリシーへのリンク、の3点。**規約本文（第6条・第8条）を変更したらこの文言も必ず見直す。**
- 規約側で明示している運営上重要な点: 管理者の確認入室（`?spy=1`。参加者に通知される。§6.9）による音声・チャットの確認、アクセス/操作記録の取得、X・プッシュ通知配信事業者など**外国にある第三者への情報送信**。
- 運営者の氏名・住所はサイト上に常時掲載せず、`contactEmail` への請求に応じて遅滞なく回答する運用（個人情報保護法32条1項の括弧書きが認める方式）。**窓口を放置するとこの方式は成立しない**点に注意。

### 3.7 アカウントの凍結・削除（管理者）

処理の実体は `app/utils/account.server.ts` に集約する（本人の退会と管理者による削除で後始末を共通化するため）。

- **凍結**（`suspendUser`）: `User.suspendedAt` / `suspendedReason` を設定し、**そのユーザーが開催中のスペースを強制終了する**（凍結したのに配信が続く状態を作らない）。終了順序は close-room と同じく「先に `endedAt` を確定 → LiveKit ルーム削除」。
- **凍結解除**（`unsuspendUser`）: `suspendedAt` / `suspendedReason` を null に戻す。終了させたスペースは復活しない。
- **削除**（`deleteUserAccount`）: 開催中ルームを閉じたうえで、`NotifyFollow`・`PushSubscription`（xId 文字列で紐づき **Cascade されない**）を明示的に削除してから `User` を削除する。Space / XFollowing は Cascade で消える。**本人の退会（`/account`）も同じ関数を通す**ので、片方だけ後始末を直し忘れることがない。
- **凍結中の制限**（画面とサーバーの両方でガードする。直接 POST されても止まる）:
  - `/spaces` … loader で凍結画面（`SuspendedNotice`）を返す。action は 403 とし、作成・削除・フォロー同期を拒否する。
  - `/spaces/:id` … loader で凍結画面を返す。ホスト・参加者いずれの立場でも入室できない。管理者の確認入室（`isSpy`）は X アカウントを持たないため対象外。
  - `/account` … loader で凍結画面を返す（サインアウトのみ可能）。
  - 判定は `getSuspensionByXId(xId)`。ホスト登録を経ないゲスト経路でも弾けるよう、`userId` ではなく **X の ID** で引く。
- 監査イベント: `admin.user.suspend`（`detail.reason` / `detail.endedSpaces`）／`admin.user.unsuspend`／`admin.user.delete`。
- 凍結画面には解除の問い合わせ先として `OPERATOR.contactEmail`（§3.6）を表示する。

---

## 4. データモデル要件（Prisma / PostgreSQL）

### User
| フィールド | 型 | 説明 |
|-----------|----|------|
| id | String(cuid) | 主キー |
| xId | String(unique) | XのユーザーID |
| username | String(unique) | Xのスクリーンネーム |
| name | String | 表示名 |
| profileImageUrl | String | プロフィール画像URL |
| followingUpdatedAt | DateTime? | フォローリスト最終同期日時 |
| agreedTermsVersion | String? | 登録時に同意した規約・ポリシーの版（`LEGAL_VERSION`）。規約導入前の既存ユーザーは null（§3.6） |
| agreedAt | DateTime? | 同意日時。メール登録では「確認メールを要求した時刻」が入る |
| suspendedAt | DateTime? | 凍結日時。非null = 凍結中（§3.7） |
| suspendedReason | String? | 凍結理由（管理画面に表示。任意） |
| createdAt / updatedAt | DateTime | 作成/更新日時 |
| spaces | Space[] | 作成したスペース |
| followings | XFollowing[] | フォロー対象（1対多） |

### XFollowing（ホストのフォロー関係・入室制御用）
- `hostXId`, `targetXId`。`@@unique([hostXId, targetXId])`、`@@index([hostXId])`。
- `host` は `User.xId` を参照し `onDelete: Cascade`。
- 「フォロー限定」入室制御に使用（NotifyFollow とは用途が別）。

### Space（音声ルーム）
| フィールド | 型 | 既定 | 説明 |
|-----------|----|------|------|
| id | String(uuid) | | 主キー（= LiveKitルーム名） |
| name | String | | スペース名/タイトル |
| userId | String | | ホスト（`User.id`）、`onDelete: Cascade` |
| isApprovalRequired | Boolean | false | 承認制フラグ |
| isAcceptingRequests | Boolean | true | 入室申請の受付可否 |
| isListed | Boolean | true | 公開一覧への表示可否 |
| endedAt | DateTime? | null | 終了時刻。null=開催中、値あり=終了済み（ステータス画面表示） |
| totalParticipants | Int | 0 | 終了時点のユニーク合計参加人数スナップショット |
| accessRequests | SpaceAccess[] | | 参加リクエスト一覧 |
| participants | SpaceParticipant[] | | 入室したユニークユーザー記録 |
| createdAt / updatedAt | DateTime | | 作成/更新日時 |

### SpaceParticipant（入室したユニークユーザーの記録）
- `spaceId`, `userId`, `name?`, `profileImageUrl?`, `joinedAt`。
- `@@unique([spaceId, userId])`、`@@index([spaceId])`、`onDelete: Cascade`。
- 合計参加人数（`totalParticipants`）の算出に使用。

### SpacePresenceEvent（入退室イベントの記録・§6.3）
- `spaceId`, `userId`（= LiveKit identity = X の xId）, `name?`, `profileImageUrl?`, `kind`（`"join" | "leave"`）, `at`。
- `@@index([spaceId, at])`、`onDelete: Cascade`。
- LiveKit webhook が確定した入退室のみを保存。画面表示（入退室記録）と OpenSearch 監査ログの両方をこの1テーブルから駆動する。

### SpaceAccess（参加リクエスト/アクセス権）
- `spaceId`, `userId`（= 参加者のX ID）, `status`（`'PENDING' | 'APPROVED' | 'DENIED'`）。
- `userName?`, `profileImageUrl?`（表示用スナップショット）。
- `remindedAt?`: 申請者が最後に「催促」した日時。ホストは更新を検知してモーダル＋通知音を出す。
- `@@unique([spaceId, userId])`、`onDelete: Cascade`。

### PushSubscription（Web Push 購読先）
- `endpoint @unique`, `p256dh`, `auth`, `userId?`, `xId?`。
- `@@index([userId])`、`@@index([xId])`。
- 通知フォロー中ホストのスペース開始通知の宛先解決に使用。

### RegistrationToken（ホスト登録用の使い捨てトークン）
- `token @unique`, `expiresAt?`, `usedAt?`（非nullで失効＝単回使用）, `usedByXId?`, `createdAt`。
- `@@index([token])`。`/admin` で発行・管理。

### NotifyFollow（通知フォロー）
- `followerXId`（通知を受け取る側）, `hostXId`（ホスト）, ホスト表示用スナップショット（`hostName?`, `hostUsername?`, `hostProfileImageUrl?`）。
- `@@unique([followerXId, hostXId])`、`@@index([hostXId])`、`@@index([followerXId])`。
- 入室制御用の `XFollowing` とは別物（公開スペース通知の宛先）。

### マイグレーション履歴（時系列）
`init` → `add_following_relation` → `add_approval_required` → `add_profile_to_space_access` → `accepting_requests_status` → `add_is_listed` → `add_push_subscription` → `add_notify_follow` → `add_space_status`（endedAt/totalParticipants + SpaceParticipant） → `add_registration_token` → `add_space_access_reminder`（remindedAt） → `add_space_presence_event`（SpacePresenceEvent） → `add_email_verification_and_smtp`（EmailVerification/SmtpConfig） → `add_terms_agreement`（User/EmailVerification に `agreedTermsVersion`・`agreedAt`。§3.6） → `add_user_suspension`（User に `suspendedAt`・`suspendedReason`。§3.7）。

---

## 5. 画面・ルーティング要件（`app/routes.ts`）

| パス | ファイル | 役割 |
|------|----------|------|
| `/`（index） | `spaces.index.tsx` | ランディング。認証済みは `/spaces`、未認証は X サインインへ誘導 |
| `/spaces` | `spaces.tsx` | スペース一覧・作成・削除・フォロー同期・プッシュ購読 |
| `/spaces/:id` | `spaces.$id.tsx` | スペース詳細（音声ルーム本体／終了後はステータス画面） |
| `/auth/twitter` | `auth.twitter.tsx` | X OAuth 認可開始 |
| `/auth/twitter/callback` | `auth.twitter.callback.tsx` | OAuth コールバック処理 |
| `/signup` | `signup.tsx` | サーバー登録案内（X連携ボタン） |
| `/signup/complete` | `signup.complete.tsx` | 登録トークンでホスト登録確定 |
| `/auth/verify-email` | `auth.verify-email.tsx` | メール確認リンクの着地。トークン消費でホスト登録確定（§3.3.1） |
| `/auth/verify-admin` | `auth.verify-admin.tsx` | ホスト作成（トークン） or ゲスト進行の選択 |
| `/auth/signout` | `auth.signout.tsx` | ログアウト（POST） |
| `/following` | `following.tsx` | 通知フォロー中ホストの一覧・解除 |
| `/account` | `account.tsx` | ホスト向けマイページ（履歴・フォロー・アカウント削除） |
| `/admin` | `admin.tsx` | 管理ダッシュボード（登録トークン発行・管理） |

| `/admin/logs` | `admin.logs.tsx` | 監査ログ閲覧（IP・アカウント横断検索、レスポンシブ。§6.8） |
| `/admin/smtp` | `admin.smtp.tsx` | SMTP 設定・テスト送信（管理者。§3.3.3） |
| `/terms` | `terms.tsx` | 利用規約（公開・認証不要。§3.6） |
| `/privacy` | `privacy.tsx` | プライバシーポリシー（公開・認証不要。§3.6） |
| `/livekit/webhook` | `livekit.webhook.tsx` | LiveKit webhook 受信（署名検証。入退室=`participant_joined/left`・`room_finished` の権威ソース。§6.3） |

> UI補助コンポーネントは `app/components/alert.tsx`（`useAlert`/`useConfirm`）のみ共通化。その他（`SpaceGrid`, `ChatBox`, `NudgeModal`, `ReactionController` 等）は各ルートファイル内に定義。

---

## 6. 機能要件

### 6.1 ランディング（`/spaces.index.tsx`）
- 認証済みなら「自分の部屋（スペース）を開く」→ `/spaces`。未認証なら `𝕏でサインイン`（`/auth/twitter?redirectTo=/spaces`）を表示する入口ページ。

### 6.2 スペース一覧（`/spaces`）
- **開催中のみ**（`endedAt: null`）の全スペースを新しい順に取得して表示（終了済みは一覧に出さない）。
- **スペース作成**（`intent=create`）: 名前必須。`isListed`（`"false"` 以外は true）で作成。公開スペースの場合、そのホストを**通知フォロー**している購読者へプッシュ通知（作成者本人は除外）。
- **スペース削除**（`intent=delete`）: 自分が所有するもののみ（`deleteMany({id,userId})`）。確認ダイアログ付き。
- **X フォロー一覧同期**（`intent=sync-following`）: `/2/users/{xId}/following?max_results=1000` を取得し、トランザクションで当該ホストの `XFollowing` を全削除→再作成、`followingUpdatedAt` を更新。
- **プッシュ購読**（`intent=subscribe-push` / `unsubscribe-push`）: ゲストも購読可。`endpoint` を一意キーに保存、`xId` 紐付け。
- UI補助: PWA インストールボタン、プッシュ購読トグル、ヘッダーメニュー、削除確認付きグリッド。

### 6.3 スペース詳細（音声ルーム / `/spaces/:id`）

#### 入室ガード（loader）
1. `?spy=1` かつ管理者セッション → **管理者の確認入室**（`canPublish:false` の聴取専用トークン。`hidden` は付けず参加者に見える。§6.9）。
2. `id === "new"` → `/spaces` へリダイレクト。
3. **未認証**（非・管理者確認入室）: ボット（OGPクローラー）には OGP 用最小データのみ返却、それ以外は `auth_redirect_to` を保存して X 認証へ。
4. **終了済み**（`endedAt` あり）: トークンを発行せず終了ステータス用データ（配信時間・合計参加人数・終了時刻）を返す。
5. **承認要否判定**: `isApprovalRequired=true` なら全非ホストが承認必須。false の場合は「ホストが `XFollowing` でフォローしている人」は自動入室（`SpaceAccess` を `APPROVED` に upsert）、それ以外は承認制。
6. `myAccess.status === 'DENIED'` は **403**。
7. **LiveKitトークン発行条件**: `isOwner || !requiresApproval || myAccess.status === 'APPROVED'`。`AccessToken` に `identity=xId`, `name`, `metadata`（`profileImageUrl`, `username`）を付与。グラント: `roomJoin`, `room=spaceId`, `canPublish`, `canSubscribe`。

#### ホスト向け管理機能（action）
| intent | 機能 |
|--------|------|
| `toggle-approval` | 承認制のON/OFF。ONにした瞬間、現在の参加者（ホスト除く）を自動で `APPROVED` に upsert。 |
| `toggle-requests` | 入室申請の受付ON/OFF。 |
| `toggle-visibility` | 公開一覧への表示ON/OFF（`isListed`）。 |
| `update-title` | タイトル更新（ホスト本人のみ、空文字不可）。 |
| `approve-user` | 申請者を承認（`APPROVED`）。 |
| `deny-user` | 申請者を拒否（`DENIED`）＋ LiveKitから強制退出（`removeParticipant`）。 |
| `revoke-access` | アクセス権削除＋強制退出。 |
| `close-room` | スペース終了（下記 6.4）。ホスト本人のみ。 |

#### ゲスト向け・共通機能（action）
- `request-access`: 入室申請。受付停止中（`isAcceptingRequests=false`）はエラー。`SpaceAccess` を `PENDING` で upsert。
- `remind-access`: **催促**。`PENDING` のときのみ `remindedAt` を更新。申請者側は申請/最終催促から10秒クールダウン。
- `follow-host` / `unfollow-host`: 通知フォロー（`NotifyFollow`）の登録/解除。
- `register-participant`: 入室したユニークユーザーを `SpaceParticipant` に upsert（合計参加人数集計用）。ユーザー情報はサーバ側でセッションの `xUser` を採用。

#### 承認制・催促UIフロー（クライアント）
- 承認制で未承認のゲストには「入室リクエスト」画面。申請後は「申請中（承認待ち）」、拒否時は「入室できません」。
- 5秒間隔で `revalidator.revalidate()` により承認状態・参加者・リクエスト一覧をポーリング更新。
- 申請者が「催促」すると `remindedAt` が更新され、ホスト側は次回再検証でその変化を検知し **`NudgeModal` + 大音量通知音（3回）** を表示。
- 権限剥奪（`APPROVED`→権限消失）を検知したらアラート後 `/spaces` へ退出（`KickHandler` は LiveKit 切断でも遷移）。

#### 音声機能（LiveKit）
- 初期は `audio=false/video=false` で接続し、「🎧 音声を聞く」押下で受信開始（自動再生制限対応）。
- マイクのON/OFFトグル（`setMicrophoneEnabled`）、権限拒否時はアラート。
- 参加者リスト: プロフィール画像、話者ハイライト（`isSpeaking`）、マイク状態、ホストは👑表示。

#### リアクション機能
- 絵文字リアクション（複数種）を `publishData`（`type=REACTION`）でブロードキャスト、3秒間表示。
- **名指しリアクション**（`DIRECT_REACTION`）: 特定参加者アイコンへ送信し、受信側にトースト表示。

#### チャット/画像/履歴同期（LiveKit DataChannel）
- **テキストチャット**: `type=CHAT`。URL自動リンク化。`DELETE_CHAT` で「削除されました」表示に置換。
- **画像送信**: base64化し 8000バイト単位のチャンク（`IMAGE_CHUNK`）で分割送信・再結合。クリップボード貼り付け対応。
- **入退室記録**: 発生源は **LiveKit webhook（サーバ権威）**。`livekit.webhook.tsx` が `participant_joined`/`participant_left`/`room_finished` を受信し、`presence.server.ts` が **猶予つきデバウンス（8秒）** で確定させる（意図せぬリロード/瞬断は「継続入室」とみなし記録しない）。確定分のみ `SpacePresenceEvent` に保存し、同時に OpenSearch へ監査ログ（`space.join`/`space.leave`）を送る。画面表示はこの DB を loader が読み、5秒ポーリングで更新する（全員同一）。管理者の確認入室（`__admin_` identity）も**記録対象に含める**（参加者への通知のため。§6.9）。参加者本人の接続元IPは webhook に含まれないため、本人のページ読込時（loader のトークン発行）に控えた IP をログへ紐付ける。
  > 旧実装（クライアント DataChannel の `type=PRESENCE` 自己申告＋ホスト検知）はリロード/切断で不正確だったため、上記の webhook 駆動へ置き換え済み。
- **チャット履歴同期**: 新規参加者が接続後1度だけ `REQUEST_HISTORY` を送信 → 既存参加者が全履歴を 30000バイト単位（`HISTORY_CHUNK`）でリクエスト元へ返送。受信側は id 名寄せ＋`timestamp→id` で決定的整列。
- 通知音は Web Audio 合成。他参加者入室時にも控えめな音。

> 注: チャット・履歴・画像・入退室ログはサーバーに永続化されず、LiveKit の DataChannel とクライアントメモリ上のみで扱われる（履歴は既存参加者からの同期で復元）。

### 6.4 スペース終了とステータス画面
- `close-room`: ホスト本人チェック後、既に終了済みならステータスへリダイレクト。先に `SpaceParticipant.count` を取得し `Space` を `{ endedAt: now, totalParticipants }` で更新してから LiveKit ルームを `deleteRoom`（順序厳守：endedAt 確定前の切断→再検証で誤遷移するのを防ぐ）。
- 終了後は loader が終了ステータス用データを返し、`SpaceEndedStatus` がホストアイコン・タイトル・配信時間・合計参加人数・終了時刻（JST）・「スペース一覧へ」を表示。URLで後から閲覧可。

### 6.5 通知フォロー（`/following`）
- 未ログインは X 認証へ。自分（`followerXId`）の `NotifyFollow` を新しい順に一覧表示。
- `intent=unfollow`: 指定ホストの通知フォローを解除。
- フォロー中ホストが公開スペースを開くとプッシュ通知が届く旨を説明。

### 6.6 マイページ（`/account`、ホスト専用）
- 取得: 終了済みスペース履歴（`endedAt` 降順）、開催中数、通知フォロー、X連携フォロー件数。
- `delete-space`: 本人の終了済みスペース履歴を削除。
- `unfollow-notify`: 通知フォロー解除。
- `delete-account`: `confirmUsername` 一致必須。`NotifyFollow`/`PushSubscription`（xId紐付けで手動掃除）＋ `User.delete`（`Space`/`XFollowing` は Cascade）をトランザクション削除しセッション破棄。
- 表示: プロフィール、スペース履歴（終了日時・参加人数・非公開バッジ・詳細/削除）、フォローサマリ、サインアウト、アカウント削除の危険操作。

### 6.7 Web Push / PWA
- **VAPID** 鍵は `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT`（既定 `mailto:admin@example.com`）で `web-push` を遅延初期化。鍵未設定時は送信をスキップ。
- `saveSubscription` / `deleteSubscription` で購読を管理。送信時 404/410 の stale 購読は自動掃除。
- `sendPushToHostFollowers(hostXId, payload)`: `NotifyFollow` から該当フォロワーの `PushSubscription` を引いて並列送信（除外指定可）。
- **通知が飛ぶのは「公開スペース作成」イベントのみ**（入室申請・催促はアプリ内通知で、プッシュは使わない）。
- Service Worker（`public/sw.js`, キャッシュ `spaces-v1`）: 静的アセットをプリキャッシュ、`fetch` はネットワーク優先（SSR/認証前提）、`push` でペイロード表示、`notificationclick` で既存ウィンドウへ focus/navigate または新規オープン。
- Manifest（`public/manifest.webmanifest`）: name/short_name "Spaces"、`start_url:/spaces`、`display:standalone`、`orientation:portrait`、theme/background `#0f172a`、icon 192/512/maskable-512。`root.tsx` の `useEffect` で `/sw.js` を登録。

### 6.8 ログ機能（監査ログ / OpenSearch）
電気通信事業者としての届出・記録保存に耐えうる水準を目標としたログ基盤。**接続元IPを必ず記録**し、IP・アカウント名（`userId`/`xId`/`username`）を横断照合できる共通スキーマで OpenSearch に集約する。

#### ログの3ジャンル
| 種別 | 内容 | 主な発生源 |
|------|------|-----------|
| system | サーバー内部イベント・エラー | 起動（`server.start`）、未捕捉例外（`unhandled.error`、5xxのみ）、Web Push 送信失敗（`push.send.failed`） |
| operation | ユーザー/管理者の「操作」（誰が・いつ・どこから・何を） | 認証（`auth.login`/`auth.register`/`auth.guest`/`auth.logout`）、スペース操作（`space.create`/`delete`/`approve-user`/`deny-user`/`revoke-access`/`close`/`toggle-*`/`update-title`/`request-access`/`remind`/`follow-host` 等）、入退室（`space.join`/`space.leave`/`space.room-finished`。LiveKit webhook 由来。§6.3）、通知フォロー、アカウント削除、管理操作（`admin.login`/`admin.token.generate` 等） |
| access | 全HTTPアクセス（3xx/4xx/5xx含む） | 最エッジ Express ミドルウェア（`server.js`） |

#### 記録スキーマ（共通）
`@timestamp`(UTC), `type`, `ip`(ip型), `ipChain`(X-Forwarded-For原文), `userAgent`, `method`, `path`, `query`, `host`, `referer`, `statusCode`, `durationMs`, `actor{authenticated,userId,xId,username,name,isAdmin,adminId}`, `action`/`outcome`/`target`(operation), `level`/`event`/`error`(system)。

#### 実装ポイント
- **アクセスログは最エッジ（`server.js` の Express ミドルウェア）で記録**する。全レスポンス（loaderのリダイレクト・404・500含む）が必ず通過する唯一の地点で記録するため、記録漏れが起きない。React Router の `entry.server` はレンダリング経路しか通らずリダイレクトを取りこぼすため、主経路には使わない。
- 静的アセット（`/assets/*`, アイコン, `sw.js`, manifest 等）はノイズ削減のためアクセスログ対象外。
- **接続元IP**は `trust proxy` 有効化＋`X-Forwarded-For` 解決（IPv4-mapped IPv6 正規化）で取得。
- **アカウント照合**はアクセスログ側でも署名済みセッションCookieを復号して `actor` を付与（DBアクセス無し）。
- 日次ローテーション index（`${OPENSEARCH_LOG_INDEX}-${type}-YYYY.MM.DD`）で保存期間を index 単位で管理。起動時に `ip`/`keyword`/`date` を明示した index テンプレートを投入。
- 送信は **fire-and-forget**。OpenSearch 障害時もアプリのリクエスト処理は止めない（失敗は30秒スロットルで警告のみ）。
- OpenSearch 送信・検索の低レベル層は `app/utils/opensearch.server.js` に集約し、アプリ（`log.server.ts`）と `server.js` で共用。

#### 閲覧（`/admin/logs`）
- 管理者セッション限定。種別・キーワード・**接続元IP（完全一致/CIDR）**・**アカウント（xId/username/userId）**・結果(outcome)・レベル・期間(JST)で絞り込み。
- 新しい順・ページング。各行に種別バッジ・IP・アカウント・ステータス・本文・生データ展開。OpenSearch 接続状態バッジを表示。
- レスポンシブ（グリッド／カードレイアウト）。アイコンは導入済みの `@heroicons/react` を使用。

### 6.9 管理者の確認入室（`?spy=1`）

安全な運営・違反行為の調査のため、管理者が聴取専用でスペースに入れる。**参加者に知らせずに聴くことはしない**（通信の秘密の観点。規約・ポリシーにも明記＝§3.6）。

- 入室条件: 管理者セッション（`isAdmin`）＋ `?spy=1`。X 連携は不要で、承認制・フォロー判定を通さない。
- トークン（`createSpyToken`）は `canPublish:false`（発話不可）／`canSubscribe:true`（聴取可）／`canPublishData:true`（チャット履歴同期の要求のみ）。**`hidden` は付けない** ＝ 通常の参加者として LiveKit に見える。
- identity は `__admin_<adminId>`、表示名は `管理者（確認中）`（`app/utils/participants.ts` の `ADMIN_IDENTITY_PREFIX` / `ADMIN_DISPLAY_NAME` が単一の真実）。
- 参加者への通知経路は3つ:
  1. `AdminPresenceBanner`（`components/space/live.tsx`）が `useParticipants()` から管理者を検出し、全員にバナーを表示。
  2. 参加者一覧に管理者タイルを表示（目アイコン＋琥珀色。マイク状態は出さない／名指しリアクションの対象外）。
  3. LiveKit webhook 経由で入退室記録（`SpacePresenceEvent`）に残る＝既存メンバーには入室音も鳴る。
- 管理者は `ParticipantRegistrar` を実行しないため **合計参加人数には計上されない**。発言・チャット・リアクション送信の UI は出さない。共有導線（URLコピー等）も出さない（`?spy=1` 付き URL の流出防止）。

---

## 7. 非機能要件・制約

### 7.1 環境変数（`.env.example`）
| 変数 | 用途 |
|------|------|
| `DATABASE_URL` | PostgreSQL 接続文字列 |
| `TWITTER_CLIENT_ID` / `TWITTER_CLIENT_SECRET` | X OAuth クライアント認証 |
| `TWITTER_CALLBACK_URL` | OAuth リダイレクトURI |
| `LIVEKIT_WS_URL` | クライアント接続用 WebSocket URL |
| `LIVEKIT_HTTP_URL` | サーバーSDK（RoomServiceClient）用 HTTP URL |
| `LIVEKIT_API_KEY` / `LIVEKIT_API_SECRET` | LiveKit トークン発行・管理 |
| `SERVER_ADMIN_PASSWORD` | **管理ダッシュボード（`/admin`）ログイン用**（ホスト登録には使わない） |
| `SESSION_SECRET` | セッション署名鍵（未設定時フォールバックあり） |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` | Web Push（VAPID） |
| `OPENSEARCH_URL` / `OPENSEARCH_USERNAME` / `OPENSEARCH_PASSWORD` / `OPENSEARCH_LOG_INDEX` | OpenSearch（ログ基盤。§6.8。`OPENSEARCH_URL` 未設定時はログ出力を no-op） |

### 7.2 実行・デプロイ
- 開発: `npm run dev`（`--host 0.0.0.0`）。本番: `npm run build` → `npm run start`（独自 Express サーバー `server.js`。アクセスログを最エッジで記録）。
  - 開発サーバー（Vite）は `server.js` を経由しないが、`vite.config.ts` の `devAccessLog` プラグインが最エッジ相当のミドルウェアで同等のアクセスログを送るため、開発でもアクセスログが記録される（Vite 内部リクエストは除外）。本番は `server.js` の Express ミドルウェアが記録する。
- Docker: Node 22 マルチステージビルド。builder で `prisma generate`（ダミー `DATABASE_URL`）＋ `react-router build` ＋ `npm prune --omit=dev`。production は `node:22-slim`／非rootユーザー、`tini -- docker-entrypoint.sh` で起動。
- `docker-entrypoint.sh`: 起動時に `prisma migrate deploy` を最大12回・5秒間隔でリトライ実行（DB起動待ち）後に `react-router-serve` を exec。マイグレーションはランタイム適用。
- Prisma v7 はアダプター（`@prisma/adapter-pg` + `pg.Pool`）方式。生成物は `generated/prisma`。

### 7.3 開発環境（devcontainer / docker-compose）
- ネットワーク `spacenet`（172.28.0.0/24）。
- **app**: `devcontainers/javascript-node:22`、ポート5173。
- **livekit**: `livekit/livekit-server:latest`、`livekit.yaml` マウント。ポート 7880（WS/HTTP）・7882/udp（メディア）・7881（ICE-TCP）。
- **database**: `postgres:17.6`（user/pass=space）。
- **opensearch**: `opensearchproject/opensearch:2.18.0`（single-node、security無効、ヒープ512m、ポート9200）。
- `livekit.yaml`: WSL2 の UDP 問題対策で coturn を使わず LiveKit の **ICE-TCP** を使用（`use_external_ip:false`, `node_ip:127.0.0.1`）。

### 7.4 セキュリティ/権限
- OAuth の `state` 検証による CSRF 対策、PKCE（S256）。
- ホスト権限操作（タイトル更新・close-room 等）はサーバー側で `xId`/所有者チェックを実施。
- 拒否・非フォロー時のエラーは意図的に詳細を秘匿。
- 登録トークンは単回使用（原子的 `updateMany`）＋有効期限で失効管理。
- アカウント削除は `confirmUsername` 一致必須。

---

## 8. 既知の課題・制約

### 8.1 仕様として許容
- **チャット/画像/履歴/入退室ログの非永続性**: サーバーには保存されず、全員退出で失われる（LiveKit DataChannel + クライアントメモリのみ）。方針により永続化は対象外。
- **`follows.read` スコープ依存**: X フォロー同期は X API のレート制限・スコープ付与に依存する。
- **`SESSION_SECRET` 未設定時のフォールバック**: 本番では必ず設定すること（未設定時はハードコード値になる）。

### 8.2 今後の検討事項
- **ログの保存期間管理**: 日次 index で分割済みだが、古い index の自動削除（ISM ポリシー / Curator 等）は未設定。届出要件に応じた保存期間の運用設定が必要。
- **入退室のデバウンス状態はプロセスメモリ保持**: `presence.server.ts` の保留退室・identity→IP は単一 Node プロセス内メモリで管理する（`server.js`／dev Vite いずれも単一プロセスのため現構成では正しい）。**アプリを多重プロセス/多重レプリカ化する場合は、猶予中の退室確定や IP 紐付けが壊れる**ため、共有ストア（Redis 等）への移行が必要。
- **入室申請・催促のプッシュ通知**: 現状はアプリ内通知（ポーリング＋通知音）のみで、Web Push は「公開スペース作成」に限定。

---

## 9. 用語

| 用語 | 定義 |
|------|------|
| ホスト | 登録トークンで登録し、スペースを作成・運営する `User` |
| ゲスト | X 認証のみでスペースに参加する非登録ユーザー |
| スペース | LiveKit ルームに対応する音声配信部屋（`Space`） |
| 承認制 | ホストの承認がないと入室できないモード（`isApprovalRequired`） |
| フォロー限定 | 承認制でない場合、ホストのフォロワー（`XFollowing`）のみ入室可能とする制御 |
| 通知フォロー | 視聴者がホストの公開スペース開始通知を受け取る関係（`NotifyFollow`） |
| 催促（リマインド） | 承認待ち申請者がホストへ承認を促す操作（`remindedAt`） |
| 管理者の確認入室 | 管理者が聴取専用で入室する診断用モード（`?spy=1`）。参加者一覧・バナー・入退室記録で全員に通知される（§6.9） |
