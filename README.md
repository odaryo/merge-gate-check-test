# merge-gate-check-test

ktc-platform PR #11719（auto-merge 待ちの PR を base ごとに 1 件ずつ base に追従させる `pr-auto-update`）が、merge queue 相当に動くかを確かめる検証用リポジトリ。

`.github/workflows/pr-auto-update.yml` と `.github/scripts/` は本物をそのまま置いている。CI 5 本はワークフロー名・ファイル名・結果ジョブ名・トリガー・結果ジョブの判定を本物と揃えたダミーで、本体ジョブは `<dir>/values/*.txt` の値が `<dir>/max.txt` 以下かを調べるだけ。backend の本体ジョブは観察しやすいよう 120 秒かかる。

## 事前設定（admin）

1. Settings → General → Pull Requests: **Allow auto-merge** を ON。Always suggest updating pull request branches も ON
2. 承認用の別アカウントを collaborator（Write）に招待する
3. GitHub App を作り、Repository permissions の Contents と Pull requests を Read and write にしてこのリポジトリにインストールする。App ID と秘密鍵を Actions secrets の `APP_ID_GITHUB_APPS` / `PRIVATE_KEY_GITHUB_APPS` に登録する
4. ruleset（対象: default ブランチと `feature/**/*`）
   - Require a pull request before merging: 承認 1、Dismiss stale approvals は OFF、Require approval of the most recent reviewable push は OFF、Allowed merge methods は Squash のみ
   - Require status checks to pass: `backend-ci-result` / `front-ci-result` / `mobile-ci-result` / `migration-ci-result` / `danger`（いずれも GitHub Actions）、**Require branches to be up to date before merging** を ON
   - 既存の必須チェック `result`（`ci.yml` の旧試験用）は外す

## シナリオ 1: 先頭が失敗したら解除され、次の PR に進む

base: `feature/merge-gate-test-1`。A・B は C より前に切ってある。

| PR | head | 変更 | 単体 | C マージ後 |
|---|---|---|---|---|
| C | `work/s1-c` | `backend/max.txt` を 3 に下げる | 緑 | - |
| A | `work/s1-a` | `backend/values/a.txt` = 5 | 緑 | 赤 |
| B | `work/s1-b` | `backend/values/b.txt` = 4 | 緑 | 赤 |

1. A・B・C の CI が緑になったら、別アカウントで 3 件とも承認する
2. C をマージする（A・B が behind になる）
3. A で Enable auto-merge、少し置いて B で Enable auto-merge
4. 期待: A に App 名義のマージコミットが入り backend-dev-test が走る。失敗すると A の auto-merge が解除されコメントが付く。続けて B に base が取り込まれ、同じく失敗して解除される。B の取り込みは A の解除より後になる

## シナリオ 2: 先頭が終わるまで後続は base を取り込まない

base: `feature/merge-gate-test-2`。

| PR | head | 変更 |
|---|---|---|
| C | `work/s2-c` | `docs/notes.md` だけ変える（base を進めるため） |
| A | `work/s2-a` | `backend/values/a.txt` = 2 |
| B | `work/s2-b` | `backend/values/b.txt` = 2 |

1. 3 件とも承認し、C をマージする（A・B が behind になる）
2. A → B の順に Enable auto-merge
3. 期待:
   - A に base が取り込まれ、backend-dev-test（約 2 分）が走る。この間 B の head は変わらず、B に新しい CI run も起きない（pr-auto-update のログは `先頭 #A: wait（ci-running）`）
   - A が緑になり GitHub の auto-merge でマージされる
   - A のマージ（closed）で起動した run が B に base を取り込み、B の CI が緑になってマージされる

## シナリオ 4: base に `.github/workflows` の変更が入ったときの update-branch

base: `feature/merge-gate-test-4`。GitHub App には Workflows 権限を付けていない（Contents と Pull requests だけ）。

| PR | head | 変更 |
|---|---|---|
| C | `work/s4-c` | `.github/workflows/cancel.yml` にコメントを 1 行足す |
| A | `work/s4-a` | `docs/s4-a.md` を足す |

1. A・C を承認し、C をマージする（A が behind になる）
2. A で Enable auto-merge
3. 見ること（pr-auto-update のログ）:
   - 403 → A の auto-merge が `update-forbidden` で解除される
   - 受け付けられたのに head が変わらない → 3 回繰り返したあと `update-failed` で解除される
   - head が変わる → A の CI が緑になりマージされる（Workflows 権限は不要）

## 見る場所

- Actions → pr-auto-update の各 run のログ（`<base> の先頭 #N: <action>（<reason>）`）
- 各 PR のタイムライン（App のマージコミット、auto-merge の有効・解除、`<!-- pr-auto-update -->` コメント）
