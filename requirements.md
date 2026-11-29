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
- **戻り先（`redirectTo` / `auth_redirect_to`）は必ず `safeRedirectTo`（`app/utils/routing.ts`）を通す**（保存時・セッションから読む時の両方。古い Cookie の救済も兼ねる）。自サイト内の絶対パスだけ許可し、`//evil.example`・`/\evil.example`・外部URL・制御文字・512文字超・`/auth/` 配下は `/spaces` に落とす（`redirectTo` は誰でもクエリで渡せるためオープンリダイレクト対策）。
  > ⚠️ 加えて **React Router の単一フェッチ（`.data`）を必ず落とす**。クライアント側遷移ではローダーが `/spaces.data?_routes=...` という内部 URL で呼ばれ（末尾 `/` のパスは `/_.data`）、`request.url` もその形になる。ここから戻り先を組み立てると X 認証後に `/spaces.data` へ document 遷移し、**ブラウザに生の turbo-stream が出て一覧の表示が壊れる**（実際に起きた事故）。ローダー内で戻り先を作るときは `redirectPathFromRequest(request)` を使う（`request.url` を直に使わない）。`SPACE_PATH_RE` によるゲスト直通判定も `.data` 付きでは外れてしまうため、この正規化が前提。

### 3.2 コールバック処理（`auth.twitter.callback.tsx`）
- `code`・`state` の存在、`state === oauth_state`、`code_verifier` の存在を検証（不一致で 400）。
- トークン交換は Basic 認証（`client_id:client_secret` を base64）で `https://api.twitter.com/2/oauth2/token` に POST。
- ユーザー情報は `/2/users/me?user.fields=profile_image_url` で取得し、`xUser`（`xId`, `username`, `name`, `profileImageUrl`）と `accessToken` をセッションに保存する（`accessToken` は「フォロー一覧同期」で再利用）。
- `redirectTo = auth_redirect_to || "/spaces"`。

#### ログイン後の分岐ロジック（重要仕様）
1. **既存ホスト**（DBに `xId` が存在）: プロフィール情報を最新化して更新し、`userId` をセッションに設定 → `redirectTo` へ。
2. **新規ユーザー かつ 個別スペースへ入室しようとしている**（`redirectTo` が `/^\/spaces\/.+/` にマッチ）: 登録画面をスキップし、ゲストとしてそのスペースへ直行（`userId` 未設定）。
3. **新規ユーザー かつ 一覧/ログインから流入**: ホスト候補とみなし `/auth/verify-admin` へ誘導。一覧は X 認証必須（§6.2）なのでゲストもこの分岐に入るが、同画面の「アカウントを作らずにゲストとして進む」で `redirectTo`（＝一覧）へ抜けられる。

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
- ログアウト（`auth.signout.tsx`）は **POST のみ** で `destroySession` を行い **`/`（ランディング）へ**。GET はランディングへ退避（破棄しない）。一覧は X 認証必須（§6.2）なので `/spaces` へ返すとログアウト直後に X 認証へ送り返される。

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
- 通知フォロー中ホストのスペース開始通知の宛先解決に使用（宛先は **`xId` で引く**ため、`xId` が null の行＝サインイン前に購読したゲストには一件も届かない）。
- **`/spaces` を開いたときに、端末に残っている購読を毎回サーバへ登録し直す**（`endpoint` キーの upsert・同一 endpoint はページセッション中1回だけ）。これが無いと「ボタンは購読済みなのに通知が来ない」状態が起きる: ① ブラウザが `endpoint` を作り直した場合（PWA 再インストール・サイトデータ削除など）サーバは古い endpoint を持ち続け送信が 404/410 で捨てられる（行も消える）、② ゲストのまま購読した行は `xId` が null のままで宛先に当たらない。

### RegistrationToken（ホスト登録用の使い捨てトークン）
- `token @unique`, `expiresAt?`, `usedAt?`（非nullで失効＝単回使用）, `usedByXId?`, `createdAt`。
- `@@index([token])`。`/admin` で発行・管理。

### NotifyFollow（通知フォロー）
- `followerXId`（通知を受け取る側）, `hostXId`（ホスト）, ホスト表示用スナップショット（`hostName?`, `hostUsername?`, `hostProfileImageUrl?`）。
- `@@unique([followerXId, hostXId])`、`@@index([hostXId])`、`@@index([followerXId])`。
- 入室制御用の `XFollowing` とは別物（公開スペース通知の宛先）。

### SpaceListVisit（スペース一覧の訪問記録＝訪問者カウンター。§6.2）
- `xId`（訪問者のX ID）, `day`（**JST の暦日** `"YYYY-MM-DD"`）, `visits`（その日の閲覧回数。参考値）, `firstSeenAt`, `lastSeenAt`。
- `@@unique([xId, day])`、`@@index([lastSeenAt])`（直近◯分の集計）、`@@index([day])`（日次カウンター）。
- **1人1日1行**に丸める（同じ人が何度開いても人数は1）。一覧は X 認証必須なので、記録されるのは必ず認証済みの訪問者。
- ⚠️ `xId` ＋ 訪問時刻は個人データ。**アクセスログと同じ保存期間（既定90日）で自動削除**する（§6.10）。

### LogPreservationHold / LogRetentionSweep（ログ保存期間の管理。§6.10）
- `LogPreservationHold`: `reason`, `kind`（`preservation`/`disclosure`/`other`）, `requestedBy?`, `targetFrom?`, `targetTo?`, **`expiresAt`（必須）**, `releasedAt?`, `createdByAdminId?`。`@@index([expiresAt])`。
- `LogRetentionSweep`: `at`, `trigger`（`scheduled`/`manual`）, `dryRun`, `policyJson`, `deletedIndices String[]`, `deletedDocs`, `heldIndices String[]`, `presenceDeleted`, `visitsDeleted`, `ok`, `error?`, `adminId?`。`@@index([at])`。
- 詳細（何のために置くテーブルか）は §6.10 を参照。

### マイグレーション履歴（時系列）
`init` → `add_following_relation` → `add_approval_required` → `add_profile_to_space_access` → `accepting_requests_status` → `add_is_listed` → `add_push_subscription` → `add_notify_follow` → `add_space_status`（endedAt/totalParticipants + SpaceParticipant） → `add_registration_token` → `add_space_access_reminder`（remindedAt） → `add_space_presence_event`（SpacePresenceEvent） → `add_email_verification_and_smtp`（EmailVerification/SmtpConfig） → `add_terms_agreement`（User/EmailVerification に `agreedTermsVersion`・`agreedAt`。§3.6） → `add_user_suspension`（User に `suspendedAt`・`suspendedReason`。§3.7） → `add_bgm_state` → `add_bgm_track` → `add_custom_emoji` → `add_custom_emoji_request` → `add_screen_sharer` → `add_log_retention`（LogPreservationHold/LogRetentionSweep。§6.10） → `add_space_list_visit`（SpaceListVisit ＋ LogRetentionSweep に `visitsDeleted`。§6.2）。

---

## 5. 画面・ルーティング要件（`app/routes.ts`）

| パス | ファイル | 役割 |
|------|----------|------|
| `/`（index） | `spaces.index.tsx` | ランディング（未認証でも開ける）。ホスト／X認証済みゲストは `/spaces` へ、未認証は X サインインへ誘導 |
| `/spaces` | `spaces.tsx` | スペース一覧（**X認証必須**。開催中＋公開スペースの履歴）・作成・削除・フォロー同期・プッシュ購読 |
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
| `/admin/retention` | `admin.retention.tsx` | ログ保存期間の状況確認・保全ホールド管理・手動スイープ（§6.10） |
| `/admin/smtp` | `admin.smtp.tsx` | SMTP 設定・テスト送信（管理者。§3.3.3） |
| `/terms` | `terms.tsx` | 利用規約（公開・認証不要。§3.6） |
| `/privacy` | `privacy.tsx` | プライバシーポリシー（公開・認証不要。§3.6） |
| `/livekit/webhook` | `livekit.webhook.tsx` | LiveKit webhook 受信（署名検証。入退室=`participant_joined/left`・`room_finished` の権威ソース。§6.3） |

> UI補助コンポーネントは `app/components/alert.tsx`（`useAlert`/`useConfirm`）のみ共通化。その他（`SpaceGrid`, `ChatBox`, `NudgeModal`, `ReactionController` 等）は各ルートファイル内に定義。

---

## 6. 機能要件

### 6.1 ランディング（`/spaces.index.tsx`）
- 3状態で出し分ける入口ページ（ここは未認証でも開ける）。
  1. **ホスト**（`userId` あり）: 「自分の部屋（スペース）を開く」→ `/spaces`
  2. **X 認証済みのゲスト**（`xUser` のみ）: 「スペース一覧へ」→ `/spaces`（一覧は X 認証必須なのでそのまま入れる。再認証させない）
  3. **未認証**: `𝕏でサインイン`（`/auth/twitter?redirectTo=/spaces`）＋「一覧の閲覧には X 認証が必要／個別スペースの概要は認証なしで見られる」旨の案内

### 6.2 スペース一覧（`/spaces`）
- 🔒 **一覧の閲覧は X 認証必須**。`xUser` セッションが無ければ `/auth/twitter?redirectTo=<元のURL（履歴のページ送りを含む）>` へリダイレクトする。**ホスト登録は不要**（X 認証済みのゲストで見られる）。戻り先は `redirectPathFromRequest(request)` で組み立てる（単一フェッチの `.data` を落とすため。§3.1 の警告を参照）。
  - ⚠️ この制限は**一覧だけ**。個別スペース（`/spaces/:id`）は未認証でも概要／終了ステータスを返す仕様（§6.3）であり、そちらへ広げてはならない（URL 共有と OGP カードが死ぬ）。
  - 新規ユーザーは X 認証後に `/auth/verify-admin`（ホスト候補）へ回る（§3.2 の分岐3）。ゲストは同画面の「アカウントを作らずにゲストとして進む」で一覧に入る。
  - ランディング（`/`）は未認証でも開ける。X 認証済みでホスト登録の無いゲストには「スペース一覧へ」を出す（これが無いとゲストの導線がホスト登録しか無くなる）。
  - ⚠️ **セッションを破棄する経路の行き先は `/`**（`auth.signout.tsx`、`account.tsx` のアカウント不整合・削除時）。`/spaces` にすると破棄直後に X 認証へ送り返され、事実上ログアウトできない。
- 👀 **訪問者カウンター**（`SpaceListVisit` / `app/utils/visits.server.ts`）: 一覧の先頭に2つ出す。
  - **直近10分の訪問者**（`VISIT_WINDOW_MINUTES`）… `lastSeenAt` が閾値より後の行を **`xId` で重複排除**して数える。⚠️ 日付をまたぐ10分窓では同一人物が2行持ちうるので、行数ではなく人数を数える（`groupBy(["xId"])`）。
  - **今日の訪問者**（JST の暦日）… `day` が今日の行数（1行=1人なので `count`）。
  - **認証済みのみカウント**。一覧は X 認証必須（上記）なので、未認証・クローラーは loader のゲートで弾かれ記録されない。ホスト／ゲストは区別しない。
  - 記録は**集計より先**に行う（自分自身が「直近10分」に入る。1人だけ見ているときに 0人 と出る違和感を避ける）。凍結ユーザーは一覧を見られないので記録しない（凍結判定の後に記録する）。
  - 同一人物の同時アクセスで upsert が unique 制約に衝突しうるため、衝突時は `updateMany` へフォールバック。**カウンターの失敗で一覧を落とさない**（記録の例外は握りつぶし、集計失敗時は `null` を返して表示を省く）。
  - 表示は loader 実行時点のスナップショット（自動更新はしない。開き直すと更新される）。
- **開催中**（`endedAt: null`）の全スペースを新しい順に取得して表示。
- 📜 **公開スペースの履歴**（`endedAt` あり かつ `isListed: true`）を `endedAt` 降順で全期間ぶん表示する。**非公開スペースは終了後も履歴に出さない**（「一覧に出さない」設定の意味を終了後も守る）。
  - 履歴は増え続けるため `?hpage=N` でページング（1ページ 24件。`HISTORY_PAGE_SIZE`）。「すべて出す」は**全件が辿れること**で、1リクエストで全件返すことではない。
  - カードは配信時間（`endedAt - createdAt`。`formatDuration`）・合計参加人数（`totalParticipants`）・終了時刻（JST）を出し、「記録を見る」で終了ステータス画面（§6.3）へ送る。配信時間はサーバー側で確定値にして渡す。
  - ⚠️ loader は `include: { user: true }` を使わず**表示に使う列だけ `select`** する（User 行をまるごと返すと `email` までクライアントへ渡る）。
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
0. **未認証でも「概要」までは見られる**（`preview`）。ログインしていない訪問者と OGP クローラーには、X 認証へリダイレクトせず概要画面（`SpacePreview`）を返す。出すのは**タイトル / ホスト / 開催中か / いま何人いるか**だけで、LiveKit トークン・チャット・参加者一覧・入退室記録・参加申請は返さない（URL を知っているだけの相手に**参加者の存在**を晒さないための線引き）。`isListed`（一覧に載せるか）とは別の話で、**非公開スペースでも概要は返す**＝従来の OGP カードと同じ扱い。終了済みの場合は認証の有無を問わず `SpaceEndedStatus`（元から公開してよい情報しか含まない）。
   - ⚠️ 未認証経路の `space` 取得は**必ず明示 `select`** にすること。認証済み経路の `include: { accessRequests: true }` を流用すると、申請者の X ID・名前がそのまま未認証クライアントへ渡る。
   - 現在人数は `RoomServiceClient.listParticipants` から数える（管理者の確認入室は除外＝参加者一覧の扱いと揃える）。LiveKit が落ちていても概要は出したいので、失敗は `null` に倒して**人数を出さないだけ**にする（0人と区別する）。
   - 参加ボタンは `/auth/twitter?redirectTo=/spaces/:id`。この `redirectTo` が `auth_redirect_to` に入り、新規ユーザーはゲスト直通でそのまま入室する（下記2.）。
7. **LiveKitトークン発行条件**: `isOwner || !requiresApproval || myAccess.status === 'APPROVED'`。`AccessToken` に `identity=xId`, `name`, `metadata`（`profileImageUrl`, `username`）を付与。グラント: `roomJoin`, `room=spaceId`, `canPublish`, `canSubscribe`、さらに **`canPublishSources` で公開できるソースを明示**する（**全員 `microphone` のみ**）。`canPublishSources` は `canPublish` より優先され、挙げていないソースは LiveKit サーバが拒否する。画面配信は枠を取れた人にだけ入室後に `updateParticipant` で付与するため、**同時に1人であることをサーバ側で担保**できる（§6.3 画面配信）。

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
- **プロフィールアイコンは必ず `Avatar`（`app/components/avatar.tsx`）で表示する**（素の `<img>` は使わない）。X の画像 URL は画像 ID を含むため本人が X で差し替えると**古い URL が 404 になる**が、この URL はログイン時の値をセッション（ゲストはこれだけ）・DB（`User` / `AccessRequest` / `SpaceParticipant` / `HostFollow` など）・LiveKit の participant metadata にスナップショットとして控えているため、差し替え後は古い URL を指したままになる。`Avatar` は読み込み失敗で既定アイコン（`/default-avatar.svg`）へ落とす。SSR された img はハイドレーション前の失敗で `onError` を取り逃すので、マウント時に `complete && naturalWidth === 0` も見て拾う。**差し替え後の新しい画像が出るのは本人の再サインイン後**（スナップショットが更新されるのはそのときだけ。特にゲストは DB に行を持たないので再サインインが唯一の機会）。
- 参加者リスト: プロフィール画像、話者ハイライト（`isSpeaking`）、マイク状態、ホストは👑表示。マイク状態はアイコンの**形**で示す（ON=`MicrophoneIcon`(solid)／OFF=`NoSymbolIcon`。色だけの区別は色覚特性や暗い画面で読み取れないため）。アイコンの入った丸バッジはアバター右下＝マイク、左下＝音量（自分にだけ効く設定）で左右対称に置く。

#### リアクション機能
- 絵文字リアクション（複数種）を `publishData`（`type=REACTION`）でブロードキャスト、3秒間表示。
- **名指しリアクション**（`DIRECT_REACTION`）: 特定参加者アイコンへ送信し、受信側にトースト表示。
- **発言者ごとの音量調整**: 参加者アイコンのモーダルにスライダー（0〜100%・5%刻み）とワンタップミュート。`RemoteParticipant.setVolume()` による**受信側ローカルのみ**の調整で、本人・他参加者には影響も通知もしない。**増幅（100%超）は行わない**: ①WebAudio（`webAudioMix` / GainNode）は media 要素経由の再生音しか Chrome のエコーキャンセラ（AEC）の参照に入らず、マイクON参加者のスピーカー音が打ち消されずに全員へエコーが返る事案が起きたため禁止、②その代替として一度実装した「同じトラックを2本目の audio 要素で重ねる」方式も、2本の再生位置が数ms ずれてコムフィルタになり声が拡声器のように濁るため撤去した（要素の volume の上限 1.0 が実装上の上限。それ以上は端末音量で上げてもらう）。音の経路は必ず audio 要素の volume に限る。「音声を聞く」ボタンのクリックハンドラ内では `room.startAudio()`（通話音声）と `unlockAudio()`（BGM・通知音用の共有 AudioContext）を呼び自動再生ブロックを解錠する。BGM の開始指示は effect（＝ジェスチャ外）で届くため、iOS 系 WebKit ではこの事前解錠がないと BGM が無音になる。解錠漏れ・後からの suspend に備え、audio.ts は suspended を検知すると「次のユーザー操作で resume する」保険リスナーを張る（running になるまで再試行。位置ズレは既存の syncBgm が5秒以内に補正）。
- **スリープ/バックグラウンド聴取**: スマホは画面ロックやタブ非表示でページの音声を止める（iOS はマイク非公開＝聴くだけのページをメディア再生扱いして音声セッションごと止める／Android Chrome は「音が出ていないタブ」を凍結しうる）。対策は3段:
  ① Audio Session API で種別を明示（聴くだけ=`playback`、マイクあり=`play-and-record`。ONの瞬間は getUserMedia 前にジェスチャ内で切り替え）。判定は `isMicrophoneEnabled` ではなく**マイクトラックが生きているか**で行う（LiveKit は既定 `stopMicTrackOnMute=false` でミュート中もマイクを掴んだままなので、そこで `playback` を宣言すると録音を伴う前提の iOS のエコーキャンセラが外れる）。
  ② キープアライブのループ再生を「音声を聞く」クリック内で開始し「常に鳴っている」状態を維持（iOS/Android 共通）。波形は **48kHz**（低いレートの要素を混ぜると iOS の音声セッションが引きずられ通話音声まで細く＝拡声器のような音になる）で、Chrome の audible 判定に引っかかるよう**完全な無音にせず** 20Hz を −80dBFS で流す（スマホのスピーカーでは再生できない帯域・音量）。OS 側で止められたら `pause` イベントで張り直す。
  ③ Media Session にメタデータを載せ、OS から「再生中のメディア」として扱わせる。併せて `play` のアクションハンドラを登録し、**ロック画面/通知パネルの再生ボタンからも復帰**できるようにする（OS のメディアコントロール押下はページ内ではユーザー操作として扱われるので `startAudio()` が通る＝画面を開いて復帰ボタンを探さなくてよい）。
  ⚠️ **通話音声と BGM は経路が違う**ことに注意。BGM は AudioContext での合成なので割り込みを越えて鳴り続けるが、通話音声は LiveKit が DOM に置く audio 要素の再生なので、止められたら鳴らし直さないと戻らない（＝「BGM だけ聞こえる」状態になる）。そのため上記に加えて、① 要素の `pause` をキャプチャで拾って即 `play()` をやり直す（画面に戻るのを待たない。2秒のクールダウンで「失敗→pause→再試行」の往復を防ぐ。キープアライブの要素は DOM に付けていないのでここには来ない）、② `useConnectionState` が Connected になった時点でも鳴らし直す（バックグラウンド中の再接続では audio 要素が作り直されており、`visibilitychange` 頼みでは画面に戻るまで無音のままになる）。
  復帰（`visibilitychange`/`pageshow`/`focus`）時は `resumeBackgroundAudio()` と `room.startAudio()` で AudioContext・キープアライブ・通話音声を鳴らし直す（iOS は割り込み後 audio 要素を paused のまま放置することがあり、その場合 `canPlayAudio` は true のままで `AudioPlaybackGuard` も出ない＝復帰手段が無くなる）。キープアライブの停止は **`LiveKitRoom` の外側（画面を離れるとき）**で行う: 再接続は key を進めてサブツリーを作り直すため、部屋の内側（`BackgroundListeningKeeper`）で止めるとキープアライブが道連れになり、開始はユーザー操作の中だけなので張り直せない（＝スリープ明けに繋ぎ直した後、次のスリープで再び無音になる）。実装は audio.ts の `setAudioSessionType` / `startBackgroundKeepAlive` / `stopBackgroundKeepAlive` / `resumeBackgroundAudio`。再生不可へ落ちた場合は画面下部に復帰ボタン（`AudioPlaybackGuard`）を出し、タップで `startAudio()` を呼び直す。
- **回線断からの再接続**: LiveKit の `disconnected` で**一覧へは飛ばさない**（スリープ中に再接続が尽きると "disconnected" になり、起こしたときには部屋から出ている＝音が聞こえない状態になっていた）。切断理由はサーバ状態の再検証で判定し、終了＝ステータス画面／強制退出＝退出モーダル／それ以外（回線断）＝画面下部に「再接続しています…」を出して `LiveKitRoom` の key を進めて繋ぎ直す（自動2秒間隔で3回まで・画面が見えている間だけ試行、以降は手動ボタン。JWT は再接続時に最新の loader 値へ差し替える）。**接続の試行そのものの失敗は `onError` で拾う**（`useLiveKitRoom` は `room.connect()` の reject を `onError` でしか通知せず、繋がる前の失敗では `disconnected` が流れないため。これを拾わないとリトライの連鎖が1回で止まり、バナーも消えて無音のまま復帰手段が無くなる。`onError` はトラック公開の失敗でも呼ばれるので、接続済みのときは無視する）。接続状態の購読は `useConnectionState`（`room.state` の直読みは LiveKit 側の変化で再レンダーされない）。復帰時は5秒周期の再検証を待たず即座に再検証する。
- **BGM（ホストが流すループ曲）**: 曲は Web Audio で合成（音源ファイル不要。「乙女の祈り」＝オルゴール／「コンギョ」＝店内BGM風）。**再生の真実はサーバの `Space.bgmStartedAt`／`bgmTrack` のみで、これが持つのは「ホストが流しているか」という意思**。各端末は loader の再検証（約5秒）で追従し、再生位置は `(サーバ現在時刻 - bgmStartedAt) mod ループ長` なので全員が同じ小節を聞く。開始・停止の API はホスト専用。
  - **会話中・画面配信中は自動で一時停止し、それが終わると再開する**（`useBgmSuspended`）。判定はマイク ON の参加者がいるか（管理者の確認入室は除く）＋発話イベント（マイクON検知の取りこぼしの保険。解除は「全員ミュート」に任せる＝話の合間で鳴り出さない）＋**画面配信中か**（配信画面の音声に BGM が重なるのを防ぐ。音声を含まない画面共有でも参加者の関心は画面にあるので一律で止める）。**この中断はサーバへ送らない**: 参加者のマイク状態は LiveKit 経由で全員が同じものを見ているため各端末が同じ判断をすれば揃うし、`bgmStartedAt` を null にすると全員ミュートに戻っても再開できない（＝ホストが押し直すまで無音）。再開位置もサーバ基準のままなので全員が同じ小節に戻る。
  - 副産物として**エコー対策になっている**: BGM は共有 AudioContext（WebAudio）経由で鳴り AEC の参照に入らないが、マイクが1本でも生きている間は誰の端末でも鳴らないため、BGM がマイクへ回り込む経路自体が閉じている。この前提のもとで音量は当初の倍（＋6dB）にしてある（`BGM_TRACKS[].gain`）。
  - 表示: 全参加者向けバッジ（`BgmIndicator`）は実際に鳴っている間だけ出す。ホストのパネル（`BgmController`）のボタンは**サーバの意思**を映し（中断中は「会話中は一時停止」と別表示）、押せば本当に止まる。
- 音量設定は localStorage（identity キー）に保存され、リロード・再入室・相手の再接続後も自動で適用し直す。既定(100%)以外の相手はアイコン左下にスピーカーバッジ（0%=ミュート/下げ=琥珀）。管理者の確認入室（spy）でも音量調整のみ利用可（送信系UIは出さない方針のまま）。

#### 画面配信（参加者全員／同時に1人）
- **ホスト・参加者を問わず、自分の画面（画面全体・ウィンドウ・タブ）を参加者全員へ配信できる。ただし部屋全体で同時に配信できるのは1人だけ**。実装は LiveKit の画面共有（`setScreenShareEnabled`）で、タブ音声など**画面の音声も一緒に流す**（`{ audio: true }`。音声取得に対応しないブラウザでは映像のみで自動再試行する。ピッカーを閉じた／許可しなかった場合（`NotAllowedError` / `AbortError`）はエラー扱いにせず黙って戻る）。
- **「1人だけ」は枠（`Space.screenSharerId`）で管理する**（`utils/screen-share.server.ts`）。値＝配信者の LiveKit identity、`null`＝空き。**ホストも例外ではなく同じ枠を取り合う**（ホストのトークンにだけ最初から権限を入れると、参加者が配信中でもホストが2枚目を流せてしまい不変条件が壊れる）。
  - **取得は原子的に行う**: `updateMany({ where: { id, endedAt: null, screenSharerId: null } })` の**更新件数が1かどうか**で勝敗を決める。`select` してから `update` する2段構えだと、同時クリックで両方が空きを見て2人とも通ってしまう。
  - 既に自分が保持者の場合は権限を張り直すだけ（**冪等**）。再接続でトークンが作り直され権限が落ちたときも、もう一度押せば同じ経路で復旧する。
  - **順序を必ず守る**: 取得＝DB を埋める→権限を付ける（失敗したら DB を戻す）／返却＝DB を空ける→権限を剥がす。逆にすると「枠は持っているのに配信できない」「枠は空いているのに権限が残っている」というズレになる。
- **画質は「配信側」と「視聴側」の2段で選べる**。役割が違うので両立する（前者＝送る映像の質をホストが決める／後者＝自分の通信量をどこまで使うかを各参加者が決める）。どちらの選択も **localStorage**（`screenShareQuality` / `screenShareReceiveQuality`）に保存し、サーバへは送らない（部屋の状態ではなく、他の参加者が知る必要もない）。読み込みは必ずマウント後（SSR に `localStorage` は無く、初期描画で分岐すると不一致になる）。
  - **配信画質（ホスト・`SCREEN_SHARE_QUALITY_OPTIONS`）**: 画面共有は「文字の読みやすさ（解像度・輪郭）」と「動きのなめらかさ（fps）」が同じ帯域を取り合うため自動では決められない。4プリセット＝**文字重視**（1080p/5fps・1.5Mbps・`contentHint:'text'`）／**バランス**（1080p/15fps・2.5Mbps・`'detail'`＝LiveKit 既定相当）／**動き重視**（720p/30fps・2.5Mbps・`'motion'`）／**軽量**（720p/5fps・600kbps・`'text'`）。`contentHint` は W3C mst-content-hint によるエンコーダへの指示で、`text`/`detail` は輪郭を保ち（文字が滲まない）`motion` はコマ数を保つ。UI は2列グリッドのカード型ラジオ（4枚あるので縦に伸ばさない）。**パネル全体は折りたたみ式で既定は閉じる**（参加者全員に出すようになり縦に長いため）。⚠️ 配信中／ほかの人が配信中の状態バッジは**閉じていても見える位置**（見出し行）に置く——開かないと自分が流しっぱなしなことに気づけない、では困る。高さのアニメーションは `grid-template-rows: 0fr↔1fr`（`AccordionPanel` と同じ手。`max-height` の決め打ちは中身の増減で頭打ちになる）。
  - **配信中の変更は撮り直さない**: `getDisplayMedia` は必ずピッカーを出すので、変更のたびに画面を選び直させるわけにはいかない。既にあるトラックへ `mediaStreamTrack.contentHint` の書き換えと `applyConstraints({width,height,frameRate})` を当てて反映する。**ビットレート上限（`screenShareEncoding`）は公開時にしか渡せないため次回の配信開始まで持ち越す**（fps を絞れば実効ビットレートは下がるので実用上の影響は小さい）。この持ち越しは UI に明記する。`applyConstraints` を拒否するブラウザでは「停止して開始し直してください」と案内する。
  - ⚠️ **Safari には `resolution` を渡さない**: getDisplayMedia に解像度を指定すると極端な低解像度でキャプチャされる WebKit のバグ（[263015](https://bugs.webkit.org/show_bug.cgi?id=263015)）があり、livekit-client 自身も既定の `resolution` をこの条件で外している。判定は公開 API の `getBrowser()` を使う。**Safari のときだけ**開始直後に `applyConstraints` を当てて解像度・fps を揃える。他のブラウザでは呼ばない（`resolution` で既に効いており、重ねるとキャプチャを余計に縮める危険があるだけ）。
  - **受信画質（各参加者）**: `RemoteTrackPublication.setVideoQuality()` で受信する simulcast レイヤーを選ぶ。選択肢は**高画質 / 低画質の2つ**。`publication` が差し替わっても（ホストが配信を止めて再開しても）選択を当て直す。配信者自身のプレビューはローカル publication で `setVideoQuality` を持たないため、この選択肢は出さない。折りたたみ中は購読を切っているので適用せず、開いたときに当て直す。
  - **simulcast の段は明示的に組む（`lowerLayers`）**。既定任せだと `computeDefaultScreenShareSimulcastPresets` が追加レイヤーを1段しか作らず「原寸か、その半分」の2択になり、視聴者の帯域が少しでも足りないと 1080p → 540p へ一気に落ちて文字が読めなくなる。→ 各プリセットに下の段を明示し、間に 720p を挟む（バランスなら 540p/625k・720p/1.1M・1080p/2.5M の3段。軽量だけは原寸が細いので中間段を作らず2段）。`screenShareSimulcastLayers` は**公開時にしか渡せない**ので、配信中の画質変更では反映されない。
  - **段が増えるぶんは `dynacast` で相殺する**（`LiveKitRoom` の `options={{ dynacast: true }}`）。誰も購読していない段の送出を止めさせないと、配信者は常に全段ぶんを上げ続けることになる。`options` はインラインで良い（`useLiveKitRoom` の依存は `JSON.stringify` した文字列で、オブジェクトの同一性では比較されない）。⚠️ **`adaptiveStream` は入れない**（表示サイズで勝手に段を落とす仕組みで、小さい枠でも文字を読ませたい画面配信には有害）。
  - ⚠️ **`setVideoQuality` に段の値をハードコードしてはいけない**（実際にこれで事故った）。どの rid が存在するかはプリセット次第で変わる（3段なら `q`/`h`/`f`、軽量は `q`/`f`）。かつて既定任せで2段しか無かった頃に `VideoQuality.HIGH` を渡したところ、最上位へ丸められず低い段（540p / 概ね 625kbps）に張り付き「配信側は綺麗なのに視聴側だけ画質が低い」状態になった。→ `publication.trackInfo.layers` が広告している `quality` から最高・最低を採る（`screenShareLayerQualities`）。段が2つ未満のときは選択肢自体を出さない。さらに「高画質」は**一度も下げていなければ `setVideoQuality` を呼ばない**（既定＝最上位レイヤーなので余計な指定をしないのが最も安全。下げたあと戻すときだけ実在する最上位を明示する）。中間段は SFU の自動降格の落とし所として効くだけで、UI では選ばせない。
  - ⚠️ **受信側から「降格するな」と指示する手段は無い**。`setVideoQuality` は上限指定であって下限ではなく、`ConnectionSettings.subscriber_allow_pause` は livekit-client が送っていない。段を落とすかは SFU が帯域推定（TWCC/REMB）で決める。固定したい場合はサーバ設定（`rtc.congestion_control.enabled: false`）しかなく、**dev の `.devcontainer/livekit.yaml` にのみ入れている**。本番で無効にすると細い回線の視聴者は段が落ちる代わりにパケットロス＝フリーズになるため入れない。
  - 結果として視聴側は **高画質 → 低画質 → 隠す（受信停止）** の3段で通信量を絞れる。
- **「1人だけ」はサーバ側で担保する**。トークンの `canPublishSources` は**全員 `microphone` のみ**で、枠を取れた人にだけ `RoomServiceClient.updateParticipant` で `screen_share` / `screen_share_audio` を後付けする。したがってクライアントを改造しても2人目は LiveKit が公開を拒否する。UI で「ほかの人が配信中」を無効表示にするのは親切のためであって、抑止しているのはサーバ側。
  - ⚠️ **権限は差分ではなく全項目を送る**（SDK 注記: *permissions are updated atomically*）。`canPublishData` を落とすとチャット・リアクションが送れなくなるので、通常入室トークンと同じ内容を必ず揃える。
  - **開始は `claim`（サーバ）→ 権限の到着を待つ → `getDisplayMedia` + publish の順**。livekit-client は publish 直前に自分でも権限を見る（`hasPermissionsToPublish`）ため、権限が届く前に始めると「ピッカーで画面を選ばせたのに 403 で失敗する」という最悪の見え方になる。待ち受けは `ParticipantEvent.ParticipantPermissionsChanged`、判定は `canPublishSources` を `Track.sourceFromProto` で変換して照合する（**段の数値をハードコードしない**）。claim の往復はユーザー操作の有効期間（transient activation・概ね5秒）に十分収まる。
  - **中断したら必ず枠を返す**: ピッカーを閉じた・権限が来なかった・publish に失敗した、いずれの経路でも `release` を投げる。返さないと本人が退室するまで誰も配信できなくなる。
  - **落ちたときの後始末は LiveKit webhook が権威**（`participant_left` / `track_unpublished`(screen_share) / `room_finished` で枠を空ける）。クライアントの自己申告に頼るとタブを閉じた・クラッシュしたケースで枠が残り、部屋が詰む。⚠️ 退室は presence 側で猶予デバウンスしているが、**枠はデバウンスしない**（瞬断で枠が空くのは取り直せばよいだけだが、枠が残るのは復旧手段が無い）。
- **ホストは強制解除できる**（`release-screen-share` に `userId` を付ける）。荒らし対策として、既存の「退出させる」と同じ位置づけの権限。配信者の権限を剥がし、残っているトラックは `mutePublishedTrack` で明示的に止める。
- **画面の音声は既存の音声経路に乗る**: LiveKit が `ScreenShareAudio` トラックとして流し、既に置いてある `RoomAudioRenderer` が audio 要素で鳴らす（＝AEC の参照に入る。BGM のような WebAudio 合成は挟まない）。受信音量の個別調整（`RemoteParticipant.setVolume`）もそのまま効く。BGM は配信中は自動で一時停止する（上記 BGM 項）。
- **表示（`ScreenShareView`・全参加者＋配信者自身のプレビュー）**: 誰も流していなければ何も描画しない。配信者はホストとは限らないので、見出しの名前は publication の持ち主から取る（loader からは渡せない）。参加者一覧より上＝画面の主役の位置に置く。
  - レスポンシブ: 横幅は親いっぱい、高さは 16:9 を基準に `max-h-[70svh]` で上限を切る（スマホの横向きで映像だけが画面を埋め、チャットや退出導線に届かなくなるのを防ぐ）。はみ出しは `object-contain` の黒帯で受け、**映像は絶対に切り取らない**（画面共有は文字が主役）。
  - **全画面ボタン**: `requestFullscreen`。div の全画面に対応しない iOS Safari では video 要素の `webkitEnterFullscreen` へ落とし、どちらも使えない端末ではボタンを出さない（押しても何も起きないボタンは故障に見える）。解除は ESC やブラウザ UI からも起きるので状態は `fullscreenchange` で追う。
  - **PiP（小窓）ボタン**: `video.requestPictureInPicture()`。全画面と違いブラウザ／タブを離れても残るので「資料を見ながら手を動かす」用途に効く。対応はばらける（Firefox は独自 UI を持つだけで API が無い／iOS Safari は標準 API の代わりに `webkitSetPresentationMode`）ので、**実際に呼べる API があるかをマウント後に確かめてからボタンを出す**（`document.pictureInPictureEnabled` と `disablePictureInPicture` も見る）。状態はブラウザ側の小窓の×からも変わるので `enterpictureinpicture` / `leavepictureinpicture` で追い、トラック差し替えで video 要素ごと作り直されるためリスナは張り直す。
    - ⚠️ **PiP と折りたたみは同時に成立しない**（畳む＝購読を切るので小窓の映像が死ぬ）。PiP 中は折りたたみボタンを出さない。
    - ⚠️ 配信が終わって表示ごと消えるときは**アンマウントで PiP を明示的に閉じる**。放置すると小窓だけが取り残されて死んだ映像を映し続ける。
    - PiP 中はブラウザが元の video を空にするため、インライン側には「小窓で再生中」と出す（何も知らせないと消えたように見える）。
  - **折りたたみ（隠す）**: 音声だけ聞きたい人（通信量・バッテリー）向け。畳んでいる間は `RemoteTrackPublication.setSubscribed(false)` で**受信自体を止める**（ただ隠すだけにしない）。画面の音声は別トラックなので鳴り続ける。このため `useTracks` は `onlySubscribed: false` で購読中でない publication も拾う（`true` だと「畳む→トラックが消える→表示ごと消える→購読が戻る」の往復になる）。「配信中か」は publication の有無、「映像が届いているか」は `publication.track` の有無で判定し、購読を戻した直後は「映像を受信しています...」を出す。
  - 折りたたみ中・下までスクロールしていない参加者にも分かるよう、画面上部の LIVE / BGM バッジの隣に **`ScreenShareIndicator`**（配信中バッジ）を並べる（3つ並ぶと狭い画面で収まらないので折り返す）。
- **📱 スマホ・タブレットのブラウザは画面配信できない（アプリ側では対応できない）**。`getDisplayMedia` は MDN の互換データ上 **iOS Safari / Chrome Android / Firefox Android / Android WebView / Samsung Internet / Opera Android のすべてで `version_added: false`**（Chrome Android 72〜88・Firefox Android 66〜79 は API が生えていたが常に `NotAllowedError` で失敗した）。つまりブラウザが画面を取得する機能自体を持っておらず、回避策は存在しない。パネルでは「アプリ側では対応できない」ことまで明示し、ボタンは出さない。判定は必ずマウント後に行う（SSR に `navigator` は無く、初期描画で分岐するとハイドレーション不一致になる）。
  - 代替として検討しうるのは**スマホのカメラ映像**（`getUserMedia({ video: { facingMode: 'environment' } })`）。これはモバイルでも動くので、同じ1枠の仕組みに `camera` ソースを乗せれば「参加者が手元のものを見せる」用途は満たせる。※未実装。
- ブラウザ側の「共有を停止」バーで止められた場合も livekit-client がトラックの `ended` を拾って公開を解除するので、`isScreenShareEnabled` が false に戻り表示も自然に追随する。
- 管理者の確認入室（§6.9）は聴取専用トークン（`canPublish:false`）のため配信はできない（`ScreenShareController` 自体を描画しない）が、**画面配信は閲覧できる**（確認中バナーの文言もこれに合わせている）。

#### チャット/画像/履歴同期（LiveKit DataChannel）
- **テキストチャット**: `type=CHAT`。URL自動リンク化。`DELETE_CHAT` で「削除されました」表示に置換。
- **カスタム絵文字**（Slack風）: 管理者が `/admin/emoji` で登録（GIF/PNG/WebP/JPEG、上限256KB、名前は `[a-z0-9_-]{1,32}`。形式はマジックバイトで判定し SVG 等は拒否）。画像は `CustomEmoji` テーブル（DB）に保存し `/emoji/:name` で配信（公開・immutable キャッシュ。URL の `?v=updatedAt` で更新反映）。チャットで `:name:` と書くと登録済みのものだけ画像に展開（未登録は文字のまま）。入力はショートコード手打ちのほか、入力欄横のピッカーモーダルからカーソル位置に挿入できる。本文はデータチャネル上プレーンテキストのまま流れるため旧クライアントにも壊れず届く。一覧は入室時の loader で取得（追加・削除の反映はページ再読み込み後）。
- **カスタム絵文字の登録申請**: 一般ユーザーはピッカーモーダル内のフォームから画像＋希望ショートコード（任意）を申請できる（`POST /emoji/request`。X認証必須・凍結中は不可・審査待ちは1人5件まで・画像検証は管理者追加と同一）。申請は `CustomEmojiRequest` に保存され、管理者が `/admin/emoji` の「登録申請」でプレビュー・申請者を確認し、**ショートコードを決定**（希望名はプリフィルのみ）して承認（`CustomEmoji` 作成＋申請削除をトランザクションで）または却下（削除。経緯は監査ログ `emoji.request.submit` / `admin.emoji.approve` / `admin.emoji.reject` に残る）。絵文字名 `request` はルーティング衝突のため予約語。
- **メッセージへのリアクション**（Slack風）: 各メッセージ横の 🙂 からピッカー（定型絵文字＋カスタム絵文字）で付与。`type=CHAT_REACTION`（`op=add/remove` のトグル）で配信し、メッセージオブジェクトの `reactions`（絵文字キー→ユーザー配列。ユーザーは identity で識別し同名衝突を避ける）へ反映。チップに人数を表示、自分の分は強調、タップで解除。**誰が押したか**は PC はホバー（`title`）、スマホは**チップの長押し（450ms）でモーダル表示**（ホバーが無いため。長押し直後の click はトグルにしない／スクロールで始まった場合は `pointercancel` で取り消す／OS の選択・共有メニューは `contextmenu` を抑止。名前は開いている間も `messages` から引き直すので表示中の付け外しに追随する）。管理者の確認入室でも一覧の閲覧は可。`reactions` はメッセージごと履歴同期に載るため途中入室でも見える。管理者の確認入室では閲覧のみ（付与UIは出さない）。
- **画像送信**: 送信前に上限（data URL 60万文字＝実体約450KB）まで縮小してから base64 の data URL を 15000文字単位のチャンク（`IMAGE_CHUNK`）で分割送信・再結合する（`app/utils/chat-transfer.ts`）。超過分は長辺と画質を段階的に落として JPEG 再エンコード（透明は白で下地、GIF はアニメーションを失うため送信者に通知）。元ファイルは 25MB まで。クリップボード貼り付け対応（複数枚は1枚ずつ直列送信）。
  > ⚠️ **チャンクは 1つずつ await して送ること**（`publishData` は送信バッファが空くまで待つので、これが背圧になる）。まとめて投げると reliable データチャネル（1パケット上限64000バイト／送信バッファ有限）が溢れて**チャネルごと壊れ、その端末は以後チャットを送受信できなくなる**。受信側は「最後の index が届いたら完成」ではなく**受信数が total に達したら完成**とし、`index`/`total` の異常値を弾き、**30秒進捗が無ければ失敗として畳む**（「画像を受信中...」で固まらせない）。送信失敗・受信失敗は自分の画面にだけ失敗表示（`isFailed`）を出す。
- **入退室記録**: 発生源は **LiveKit webhook（サーバ権威）**。`livekit.webhook.tsx` が `participant_joined`/`participant_left`/`room_finished` を受信し、`presence.server.ts` が **猶予つきデバウンス（8秒）** で確定させる（意図せぬリロード/瞬断は「継続入室」とみなし記録しない）。確定分のみ `SpacePresenceEvent` に保存し、同時に OpenSearch へ監査ログ（`space.join`/`space.leave`）を送る。画面表示はこの DB を loader が読み、5秒ポーリングで更新する（全員同一）。管理者の確認入室（`__admin_` identity）も**記録対象に含める**（参加者への通知のため。§6.9）。参加者本人の接続元IPは webhook に含まれないため、本人のページ読込時（loader のトークン発行）に控えた IP をログへ紐付ける。**監査ログにはスペース名も添える**（`spaceNameForLog`。webhook はルーム名＝スペースIDしか持たないため、`/admin/logs` 側で「どのスペースの入退室か」が追えるように補う。`space.room-started`/`space.room-finished` も同様）。
  > 旧実装（クライアント DataChannel の `type=PRESENCE` 自己申告＋ホスト検知）はリロード/切断で不正確だったため、上記の webhook 駆動へ置き換え済み。
- **チャット履歴同期**: 新規参加者が接続後1度だけ `REQUEST_HISTORY` を送信 → 既存参加者が全履歴を 30000文字単位（`HISTORY_CHUNK`）で**1チャンクずつ await しながら**リクエスト元へ返送。受信側は id 名寄せ＋`timestamp→id` で決定的整列（受信数が total に達してから組み立て、壊れた JSON は捨てて手元の表示を保つ）。履歴 JSON は 200万文字を上限とし、超えるときは**古い画像から落として本文（「古い画像は履歴に含まれません」）に置き換える**（画像を全部載せると数MBになり履歴の配信自体がデータチャネルを壊す）。受信途中・失敗のメッセージは配らない。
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
- **インストールボタン**（`PwaInstallButton`）: `beforeinstallprompt` を控えてあればそれを `prompt()`（＝ブラウザ標準のインストール画面）。**無い環境（iOS/iPadOS には API が存在しない）では端末別の手順モーダル**を出す（UA から ios / android / desktop を判定。iPadOS はデスクトップ表記で来るのでタッチ数で見分ける）。X・LINE 等のアプリ内ブラウザは追加できないため、UA で検知して「Safari / Chrome で開く」よう促す一行を添える。iOS はホーム画面に追加した PWA でないとプッシュ通知も受け取れないので、この案内は通知の入口も兼ねる。
  - ⚠️ 手順モーダルは**必ず共通アラート（`useAlert`＝root の `AlertProvider` が描画）で出す**。このボタンはヘッダーのドロップダウン内にあり、メニューは中身をクリックすると閉じる＝ボタンごとアンマウントされるため、自前のモーダルをボタン側に持たせると開いた瞬間に道連れで消える。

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
- 日次ローテーション index（`${OPENSEARCH_LOG_INDEX}-${type}-YYYY.MM.DD`）で保存期間を index 単位で管理（自動削除は §6.10）。起動時に `ip`/`keyword`/`date` を明示した index テンプレートを投入。
- 送信は **fire-and-forget**。OpenSearch 障害時もアプリのリクエスト処理は止めない（失敗は30秒スロットルで警告のみ）。
- OpenSearch 送信・検索の低レベル層は `app/utils/opensearch.server.js` に集約し、アプリ（`log.server.ts`）と `server.js` で共用。

#### 閲覧（`/admin/logs`）
- 管理者セッション限定。種別・キーワード・**接続元IP（完全一致/CIDR）**・**アカウント（xId/username/userId）**・**操作(action)**・**対象スペースID**・結果(outcome)・レベル・期間(JST)で絞り込み。
- **操作(action) の絞り込み**は3つの書式を受ける（`buildActionFilter`）。`space.join`（完全一致）／`space.join,space.leave`（カンマ区切りでいずれか）／`auth.*`（末尾 `*` で前方一致）。`action` は keyword マッピングなので `term`/`terms`/`prefix` がそのまま効く。
- **よく使う絞り込み（プリセット）**をチップで用意する：`入退室` / `入退室＋開始終了` / `認証` / `管理操作` / `拒否された操作` / `エラー`。**IP・アカウント・期間の絞り込みは維持したまま種別と操作だけを差し替える**（＝「あのユーザーの入退室だけ」が1クリックで出る）。現在の絞り込みと一致するチップは選択状態を表示。
- **入退室は日本語バッジ**（`入室` / `退室` / `スペース開始` / `スペース終了`）を行頭に出す。生の action だけだと一覧をスクロールして拾いにくいため。
- **操作対象のチップ**を行に出す。スペースなら**「そのスペースの入退室」へのリンク**（`?type=operation&action=space.join,space.leave&target=<spaceId>`）。スペース名が無い古い記録はIDの先頭8桁を出す（生データを開かずに対象が分かる）。
- 新しい順・ページング。各行に種別バッジ・IP・アカウント・ステータス・本文・生データ展開。OpenSearch 接続状態バッジを表示。
- レスポンシブ（グリッド／カードレイアウト）。アイコンは導入済みの `@heroicons/react` を使用。

### 6.9 管理者の確認入室（`?spy=1`）

安全な運営・違反行為の調査のため、管理者が聴取専用でスペースに入れる。**参加者に知らせずに聴くことはしない**（通信の秘密の観点。規約・ポリシーにも明記＝§3.6）。

- 入室条件: 管理者セッション（`isAdmin`）＋ `?spy=1`。X 連携は不要で、承認制・フォロー判定を通さない。
- トークン（`createSpyToken`）は `canPublish:false`（発話・画面配信いずれも不可）／`canSubscribe:true`（音声の聴取とホストの画面配信の閲覧が可）／`canPublishData:true`（チャット履歴同期の要求のみ）。**`hidden` は付けない** ＝ 通常の参加者として LiveKit に見える。
- identity は `__admin_<adminId>`、表示名は `管理者（確認中）`（`app/utils/participants.ts` の `ADMIN_IDENTITY_PREFIX` / `ADMIN_DISPLAY_NAME` が単一の真実）。
- 参加者への通知経路は3つ:
  1. `AdminPresenceBanner`（`components/space/live.tsx`）が `useParticipants()` から管理者を検出し、全員にバナーを表示。
  2. 参加者一覧に管理者タイルを表示（目アイコン＋琥珀色。マイク状態は出さない／名指しリアクションの対象外）。
  3. LiveKit webhook 経由で入退室記録（`SpacePresenceEvent`）に残る＝既存メンバーには入室音も鳴る。
- 管理者は `ParticipantRegistrar` を実行しないため **合計参加人数には計上されない**。発言・チャット・リアクション送信の UI は出さない。共有導線（URLコピー等）も出さない（`?spy=1` 付き URL の流出防止）。

---

### 6.10 ログの保存期間（自動削除 / 保全ホールド）
ログは**一定期間だけ保持し、期限を過ぎたものを自動削除する**。実装は `app/utils/log-retention.server.js`（純粋ロジック＋index 操作）／`app/utils/log-retention-sweeper.server.ts`（DB・スケジューラ）、画面は `/admin/retention`。方針の詳細は `docs/logging-policy.md`「保存期間」。

#### 保存期間（既定値・環境変数で変更可。範囲 7〜1825日）
| 対象 | 既定 | 環境変数 |
|------|------|----------|
| access（通信履歴。接続元IPを含む） | 90日 | `LOG_RETENTION_DAYS_ACCESS` |
| operation（操作記録） | 180日 | `LOG_RETENTION_DAYS_OPERATION` |
| system（内部イベント・例外） | 30日 | `LOG_RETENTION_DAYS_SYSTEM` |
| 入退室記録（DB `SpacePresenceEvent`） | 180日 | `LOG_RETENTION_DAYS_PRESENCE` |
| 一覧の訪問記録（DB `SpaceListVisit`。§6.2） | access と同じ（90日） | （access の設定に従う） |

保存期間は**画面から変更できない**（環境変数のみ）。運用者が意図せず無期限保存／即削除に倒せてしまうのを避け、変更をデプロイの記録に残すため。

#### 法令上の位置づけ（日本）
- **上限がある理由**: 電気通信事業法4条（通信の秘密）・総務省ガイドラインは通信履歴を「業務の遂行上必要な範囲で**保存期間を定めて**」記録することを求め、個人情報保護法22条は必要がなくなった個人データの遅滞ない消去を求める。→ 無期限保存はしない。
- **下限がある理由**: 情報流通プラットフォーム対処法（旧プロバイダ責任制限法）の発信者情報開示請求・捜査照会に応じるには記録が残っている必要がある（実務上3ヶ月以上）。→ `ADVISED_MIN_DAYS`（access/operation は90日）を下回る設定には警告を出す（強制はしない）。
- **消してはいけない場合**: 刑事訴訟法197条3項の保全要請（30日以内・延長で最長60日）の対象は保存期間を過ぎても消去できない。→ **保全ホールド**で除外する。

#### 保全ホールド（`LogPreservationHold`）
- 種別（保全要請 / 開示請求 / その他）・理由・要請元・**対象期間**（省略可。空欄で全期間）・**失効日（必須）** を `/admin/retention` から登録。有効なホールドの対象期間に入る index と入退室記録はスイープの対象外。
- `expiresAt` は必須。無期限ホールドを許すと実質的な無期限保存になり、「保存期間を定めて記録する」前提が崩れる。失効すれば自動的に通常の保存期間へ戻る。
- 手動解除も可能（解除後は次回のスイープで削除され得る）。作成・解除は operation ログ（`admin.log-retention.hold.create` / `.release`）に残る。

#### 削除の単位・境界・安全装置
- 削除は**日次 index 単位**。index 内の最新ドキュメントはその日の 23:59:59 UTC なので、`日付 + 保存日数 + 1日` 以降になるまで削除しない（保存期間内のログを巻き込まないための安全側の丸め。境界では最大1日ぶん長く残る）。
- 命名規則（`${base}-(system|operation|access)-YYYY.MM.DD`）に**完全一致しない index は絶対に削除しない**。ワイルドカード・カンマ区切り・他システムの index を誤って消さないための最後の砦。
- OpenSearch 未設定・到達不能でも DB 側（入退室記録・一覧の訪問記録）のスイープは実行する。
- DB 側の削除も**保全ホールドを尊重する**。全期間ホールドがあれば1件も消さず、期間指定ホールドはその期間の行だけ除外する（`SpacePresenceEvent.at` / `SpaceListVisit.lastSeenAt`）。

#### 実行タイミングと証跡
- サーバー起動の1分後に1回（キャッチアップ。デプロイ時刻次第で永久に実行されない事故を防ぐ）＋以後毎日 JST 4時（`LOG_RETENTION_SWEEP_HOUR_JST`）。起動フックは `app/entry.server.tsx` の `startRetentionScheduler()`（サーバービルド読み込み時に1回だけ評価される）。`LOG_RETENTION_SWEEP_ENABLED=false` で停止。
- 削除の証跡は **`LogRetentionSweep`（DB）** に残す。`system` ログにだけ書くと**その記録自体が保存期間で消えて**ポリシー遵守を立証できなくなるため。何も削除しなかった定期実行は記録しない（no-op で埋めない）。
- `/admin/retention` では、各 index の残り日数・削除対象・ホールド保持の内訳、入退室記録の超過件数、過去のスイープ記録を表示し、手動スイープ（確認モーダル付き）も実行できる。
  - ⚠️ 画面のコンポーネントは `log-retention.server.js` を**直接 import しない**。保存期間の上限/下限（`MIN`/`MAX`/`ADVISED_MIN`）は loader が返す `overview.limits` から受け取る。`.server` モジュールを `loader`/`action` 以外から参照すると、**dev と `tsc` は通るのに本番ビルドだけ**「Server-only module referenced by client」で失敗する（`npm run build` でしか検出できない）。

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
| `LOG_RETENTION_DAYS_ACCESS` / `_OPERATION` / `_SYSTEM` / `_PRESENCE` | ログの保存期間（日。既定 90/180/30/180。範囲 7〜1825。§6.10） |
| `LOG_RETENTION_SWEEP_HOUR_JST` / `LOG_RETENTION_SWEEP_ENABLED` | 自動削除の実行時刻（JSTの時。既定4）と有効/無効（既定 有効。§6.10） |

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
- **ログの保存期間管理**: アプリ側の日次スイープで自動削除する（§6.10。ISM ポリシー / Curator は使わない＝保全ホールドの判定をアプリのロジックに閉じ込めるため）。**保存期間の既定値（access 90日 / operation 180日 / system 30日）が自サービスの届出内容・運用実態に合っているかは、公開前に法律専門家の確認を受けること**（法令が具体的な日数を定めているわけではなく、下限も上限も「必要な範囲」の解釈による）。
- **スイープはアプリのプロセス内タイマー**: 多重プロセス/多重レプリカ化すると各プロセスが同じスイープを走らせる（削除自体は冪等なので害はないが、`LogRetentionSweep` の記録が重複する）。外部スケジューラ（cron / k8s Job）から `/admin/retention` の手動スイープ相当を叩く構成へ移す余地がある。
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
