// pr-auto-update: auto-merge 待ちの PR を base ごとに古い順に並べ、先頭 1 件だけ base に追従させる。
// 呼び出し元: .github/workflows/pr-auto-update.yml（actions/github-script）
//
// 必須チェックの一覧は次の 3 か所で揃える。CI ワークフローを追加・改名したときは全部を直す。
//   - ruleset `feature branch` の必須チェック（admin 設定）
//   - .github/workflows/pr-auto-update.yml の on.workflow_run.workflows（ワークフロー名）
//   - 本ファイルの REQUIRED_WORKFLOW_FILES（ワークフローのファイル名）
//
// セキュリティ: PR 側のコードは checkout・実行しない。PR 由来の値（ブランチ名など）は API からだけ取得する。

'use strict';

// 必須チェックに対応するワークフロー（ファイル名）
const REQUIRED_WORKFLOW_FILES = [
  'backend-dev-test.yml',
  'front-dev-test.yml',
  'mobile-webview-test.yml',
  'backend-dev-migration-test.yml',
  'check-pr-branch-rules.yml',
];

// 対象の base（ruleset `feature branch` の対象 refs/heads/feature/**/* と揃える）
const TARGET_BASE_PATTERN = /^feature\/.+/;

// main → sprint の自動 PR は対象外。待ち行列に入れず、auto-merge の解除もしない
const EXCLUDED_HEAD_PATTERN = /^main$/;

// update-branch できない head（保護ブランチ）。auto-merge を解除して次の PR に進む
const PROTECTED_HEAD_PATTERNS = [
  /^main$/,
  /^feature\//,
  /^release\//,
  /^client-test$/,
];

// 同じ head SHA のまま待てる時間
const WAIT_TIMEOUT_MS = 60 * 60 * 1000;

// workflow run の結論のうち合格とみなすもの
const PASSING_CONCLUSIONS = new Set(['success', 'neutral', 'skipped']);

const MERGEABLE_RETRY = { attempts: 4, intervalMs: 5000 };
const UPDATE_BRANCH_RETRY = { attempts: 3, intervalMs: 10000 };
const HEAD_CHANGE_WAIT = { timeoutMs: 60000, intervalMs: 5000 };

const COMMENT_MARKER = '<!-- pr-auto-update -->';

const PR_FIELDS = `
  id
  number
  url
  isDraft
  isCrossRepository
  baseRefName
  headRefName
  headRefOid
  mergeable
  reviewDecision
  autoMergeRequest { enabledAt }
  baseRef { target { oid } }
  commits(last: 1) { nodes { commit { committedDate } } }
`;

// ---------------------------------------------------------------------------
// 純粋な判定ロジック（単体テスト対象）
// ---------------------------------------------------------------------------

/**
 * open PR の一覧から、base ごとの待ち行列（auto-merge 有効化の古い順）を作る。
 * 承認の有無はここでは見ない（未承認の PR は処理時に飛ばす）。
 */
function buildQueues(prs) {
  const queues = new Map();
  for (const pr of prs) {
    if (!pr.autoMergeRequest || pr.isDraft) continue;
    if (!TARGET_BASE_PATTERN.test(pr.baseRefName)) continue;
    if (EXCLUDED_HEAD_PATTERN.test(pr.headRefName)) continue;
    if (!queues.has(pr.baseRefName)) queues.set(pr.baseRefName, []);
    queues.get(pr.baseRefName).push(pr);
  }
  for (const queue of queues.values()) {
    queue.sort(
      (a, b) =>
        Date.parse(a.autoMergeRequest.enabledAt) -
          Date.parse(b.autoMergeRequest.enabledAt) || a.number - b.number
    );
  }
  return queues;
}

function isProtectedHead(pr) {
  return (
    pr.isCrossRepository ||
    PROTECTED_HEAD_PATTERNS.some((p) => p.test(pr.headRefName))
  );
}

function workflowFileOf(run) {
  // path は ".github/workflows/x.yml" または ".github/workflows/x.yml@refs/..." の形
  const path = (run.path || '').split('@')[0];
  return path.slice(path.lastIndexOf('/') + 1);
}

function runTime(run) {
  return Math.max(
    Date.parse(run.created_at) || 0,
    Date.parse(run.run_started_at) || 0
  );
}

/**
 * head SHA の workflow run 一覧から、必須ワークフローごとの最新 run で CI の状態を判定する。
 * check run ではなく workflow run を見るのは、結果ジョブの check run が依存ジョブの完了まで作られず、
 * その間は前の run の結果が一覧に残るため。
 *
 * @returns {{state: 'failure'|'running'|'success', failed: object[], pending: string[], latestRunAt: number|null}}
 */
function summarizeRuns(runs, requiredFiles = REQUIRED_WORKFLOW_FILES) {
  const latestByFile = new Map();
  for (const run of runs) {
    const file = workflowFileOf(run);
    if (!requiredFiles.includes(file)) continue;
    const current = latestByFile.get(file);
    if (
      !current ||
      Date.parse(run.created_at) > Date.parse(current.created_at) ||
      (run.created_at === current.created_at && run.id > current.id)
    ) {
      latestByFile.set(file, run);
    }
  }

  const failed = [];
  const pending = [];
  let latestRunAt = null;
  for (const file of requiredFiles) {
    const run = latestByFile.get(file);
    if (!run) {
      // update-branch や push の直後で run がまだ作られていない
      pending.push(file);
      continue;
    }
    latestRunAt = Math.max(latestRunAt ?? 0, runTime(run));
    if (run.status !== 'completed') {
      pending.push(file);
    } else if (!PASSING_CONCLUSIONS.has(run.conclusion)) {
      failed.push(run);
    }
  }

  const state =
    failed.length > 0 ? 'failure' : pending.length > 0 ? 'running' : 'success';
  return { state, failed, pending, latestRunAt };
}

/**
 * 待ち始めの時刻。状態は保存せず、次の最大値から求める。
 * - head SHA の最新 workflow run の作成・開始時刻（Re-run で更新される）
 * - auto-merge を有効にした時刻（解除後に再度有効にした場合に数え直すため）
 * - head コミットの日時（update-branch 直後で run がまだない場合のため）
 */
function waitStartedAt({ latestRunAt, enabledAt, committedDate }) {
  return Math.max(
    latestRunAt ?? 0,
    Date.parse(enabledAt) || 0,
    Date.parse(committedDate) || 0
  );
}

/**
 * 先頭の PR に対して取る行動を決める。上から順に判定する。
 *
 * @returns {{action: 'disable'|'update'|'wait', reason: string, detail?: object}}
 *   disable: auto-merge を解除してコメントし、次の PR に進む
 *   update:  base を取り込む（update-branch）
 *   wait:    何もしない（CI の完了、または GitHub の auto-merge を待つ）。この base の処理を終える
 */
function decideAction({ pr, ci, behindBy, now }) {
  if (isProtectedHead(pr)) {
    return { action: 'disable', reason: 'protected-head' };
  }
  if (pr.mergeable === 'CONFLICTING') {
    return { action: 'disable', reason: 'conflict' };
  }
  if (ci.state === 'failure') {
    return {
      action: 'disable',
      reason: 'ci-failure',
      detail: { failed: ci.failed },
    };
  }
  if (behindBy > 0) {
    return { action: 'update', reason: 'behind' };
  }
  const startedAt = waitStartedAt({
    latestRunAt: ci.latestRunAt,
    enabledAt: pr.autoMergeRequest?.enabledAt,
    committedDate: pr.commits?.nodes?.[0]?.commit?.committedDate,
  });
  if (now - startedAt > WAIT_TIMEOUT_MS) {
    return {
      action: 'disable',
      reason: 'timeout',
      detail: { ciState: ci.state, pending: ci.pending },
    };
  }
  return {
    action: 'wait',
    reason: ci.state === 'running' ? 'ci-running' : 'waiting-merge',
  };
}

function buildComment(reason, detail = {}) {
  const lines = [
    COMMENT_MARKER,
    '### auto-merge を解除しました（pr-auto-update）',
    '',
  ];
  switch (reason) {
    case 'protected-head':
      lines.push(
        'head が保護ブランチ（`main` / `feature/**` など）またはフォークのため、base を自動で取り込めません。',
        'base を最新にしてから手動でマージしてください。'
      );
      break;
    case 'conflict':
      lines.push(
        'base とコンフリクトしています。',
        `コンフリクトを解消して push したあと、再度「Enable auto-merge」を押してください。`
      );
      break;
    case 'ci-failure': {
      lines.push('必須の CI が失敗しました。', '');
      for (const run of detail.failed || []) {
        lines.push(`- [${run.name}](${run.html_url})（${run.conclusion}）`);
      }
      lines.push(
        '',
        'CI のエラーを解消したあと、再度「Enable auto-merge」を押してください。',
        '一時的な失敗で Re-run する場合は、先に「Re-run failed jobs」を押してから「Enable auto-merge」を押してください。逆の順だと、失敗したままの CI を見てすぐに再び解除されます。'
      );
      break;
    }
    case 'timeout':
      lines.push(
        `同じ head のまま ${WAIT_TIMEOUT_MS / 60000} 分を超えてもマージされなかったため、待ち行列を先に進めました。`,
        detail.pending?.length
          ? `完了していない CI: ${detail.pending.map((f) => `\`${f}\``).join(', ')}`
          : 'CI は緑ですが、承認など別の要件でマージが止まっている可能性があります。',
        '',
        '原因を確認したあと、再度「Enable auto-merge」を押してください。'
      );
      break;
    case 'update-forbidden':
      lines.push(
        'base の取り込み（update-branch）が権限不足で拒否されました（403）。',
        'base に `.github/workflows` の変更が含まれる場合、GitHub App に Workflows 権限が必要なことがあります。',
        '「Update branch」を手動で押して base を取り込んだあと、再度「Enable auto-merge」を押してください。'
      );
      if (detail.message) lines.push('', `> ${detail.message}`);
      break;
    case 'update-failed':
      lines.push(
        `base の取り込み（update-branch）が ${UPDATE_BRANCH_RETRY.attempts} 回続けて失敗しました。`,
        '「Update branch」を手動で押して base を取り込んだあと、再度「Enable auto-merge」を押してください。'
      );
      if (detail.message) lines.push('', `> ${detail.message}`);
      break;
    default:
      lines.push(reason);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// API 呼び出し
// ---------------------------------------------------------------------------

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createApi({ github, appGithub, owner, repo }) {
  return {
    async listOpenPullRequests() {
      const prs = [];
      let cursor = null;
      do {
        const result = await github.graphql(
          `query($owner: String!, $repo: String!, $cursor: String) {
            repository(owner: $owner, name: $repo) {
              pullRequests(states: OPEN, first: 50, after: $cursor) {
                pageInfo { hasNextPage endCursor }
                nodes { ${PR_FIELDS} }
              }
            }
          }`,
          { owner, repo, cursor }
        );
        const page = result.repository.pullRequests;
        prs.push(...page.nodes);
        cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
      } while (cursor);
      return prs;
    },

    async getPullRequest(number) {
      const result = await github.graphql(
        `query($owner: String!, $repo: String!, $number: Int!) {
          repository(owner: $owner, name: $repo) {
            pullRequest(number: $number) { state ${PR_FIELDS} }
          }
        }`,
        { owner, repo, number }
      );
      return result.repository.pullRequest;
    },

    async listWorkflowRuns(headSha) {
      return github.paginate(github.rest.actions.listWorkflowRunsForRepo, {
        owner,
        repo,
        head_sha: headSha,
        event: 'pull_request',
        per_page: 100,
      });
    },

    async behindBy(baseSha, headSha) {
      const { data } = await github.rest.repos.compareCommitsWithBasehead({
        owner,
        repo,
        basehead: `${baseSha}...${headSha}`,
        per_page: 1,
      });
      // base にあって head にないコミットの数
      return data.behind_by;
    },

    async updateBranch(number, expectedHeadSha) {
      // GITHUB_TOKEN で head を更新すると pull_request の run が承認待ちになるため App トークンを使う
      return appGithub.rest.pulls.updateBranch({
        owner,
        repo,
        pull_number: number,
        expected_head_sha: expectedHeadSha,
      });
    },

    async disableAutoMerge(pr, body) {
      // 解除は contents: write 相当の権限を要する可能性があるため、App トークンで行う
      await appGithub.graphql(
        `mutation($id: ID!) {
          disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId }
        }`,
        { id: pr.id }
      );
      await appGithub.rest.issues.createComment({
        owner,
        repo,
        issue_number: pr.number,
        body,
      });
    },
  };
}

// ---------------------------------------------------------------------------
// 処理本体
// ---------------------------------------------------------------------------

// 以下の関数は ctx = { api, core, sleep, now, errors } を受け取る

/** mergeable が UNKNOWN の間は数秒おきに取り直す。確定しなければ null を返す */
async function refreshUntilMergeableKnown({ api, core, sleep }, pr) {
  let current = pr;
  for (
    let i = 0;
    current.mergeable === 'UNKNOWN' && i < MERGEABLE_RETRY.attempts;
    i++
  ) {
    core.info(
      `#${pr.number}: mergeable が UNKNOWN のため ${MERGEABLE_RETRY.intervalMs / 1000} 秒待って取り直します`
    );
    await sleep(MERGEABLE_RETRY.intervalMs);
    current = await api.getPullRequest(pr.number);
  }
  return current.mergeable === 'UNKNOWN' ? null : current;
}

/** head が oldSha から変わるのを待つ。変われば true、時間内に変わらなければ false を返す */
async function waitForHeadChange({ api, core, sleep }, number, oldSha) {
  for (
    let waited = 0;
    waited < HEAD_CHANGE_WAIT.timeoutMs;
    waited += HEAD_CHANGE_WAIT.intervalMs
  ) {
    await sleep(HEAD_CHANGE_WAIT.intervalMs);
    const pr = await api.getPullRequest(number);
    if (pr.headRefOid !== oldSha) {
      core.info(`#${number}: head が ${pr.headRefOid} に更新されました`);
      return true;
    }
  }
  return false;
}

/**
 * update-branch を実行する。
 * 失敗（422、または受け付けられたのに head が変わらない）は数回まで繰り返し、続けば解除して次の PR に進む。
 * head が変わらない失敗を数えないと、毎回の起動で取り込みを繰り返して待ち行列が止まる。
 * @returns {'stop'|'next'} stop: この base の処理を終える / next: 解除したので次の PR に進む
 */
async function updateBranch(ctx, pr, disable) {
  const { api, core, sleep } = ctx;
  let lastMessage = '';
  for (let attempt = 1; attempt <= UPDATE_BRANCH_RETRY.attempts; attempt++) {
    try {
      await api.updateBranch(pr.number, pr.headRefOid);
      core.info(`#${pr.number}: update-branch を受け付けました`);
      if (await waitForHeadChange(ctx, pr.number, pr.headRefOid)) return 'stop';
      lastMessage = `update-branch は受け付けられましたが、${HEAD_CHANGE_WAIT.timeoutMs / 1000} 秒以内に head が更新されませんでした`;
    } catch (error) {
      if (error.status === 403) {
        await disable(pr, 'update-forbidden', { message: error.message });
        return 'next';
      }
      if (error.status !== 422) throw error;
      lastMessage = `422: ${error.message}`;
    }

    core.info(
      `#${pr.number}: update-branch に失敗しました（${attempt} 回目）: ${lastMessage}`
    );
    const latest = await api.getPullRequest(pr.number);
    if (latest.state !== 'OPEN' || latest.headRefOid !== pr.headRefOid)
      return 'stop';
    if (latest.mergeable === 'CONFLICTING') {
      await disable(latest, 'conflict');
      return 'next';
    }
    if (
      (await api.behindBy(latest.baseRef.target.oid, latest.headRefOid)) === 0
    )
      return 'stop';
    if (attempt < UPDATE_BRANCH_RETRY.attempts)
      await sleep(UPDATE_BRANCH_RETRY.intervalMs);
  }
  await disable(pr, 'update-failed', { message: lastMessage });
  return 'next';
}

async function processQueue(ctx, base, queue) {
  const { api, core, now } = ctx;
  // 解除に失敗しても待ち行列を止めないよう、記録だけして次の PR に進む（run は最後に失敗させる）
  const disable = async (pr, reason, detail) => {
    core.info(`#${pr.number}: auto-merge を解除します（${reason}）`);
    try {
      await api.disableAutoMerge(pr, buildComment(reason, detail));
    } catch (error) {
      core.error(
        `#${pr.number}: auto-merge の解除に失敗しました: ${error.message}`
      );
      ctx.errors.push(`#${pr.number}`);
    }
  };

  for (const queued of queue) {
    if (queued.reviewDecision !== 'APPROVED') {
      // 未承認の PR が先頭に居座ると待ち行列全体が止まるため飛ばす
      core.info(`#${queued.number}: 未承認のため飛ばします`);
      continue;
    }

    const pr = await refreshUntilMergeableKnown(ctx, queued);
    if (!pr) {
      core.info(
        `#${queued.number}: mergeable が確定しないため、次の起動に任せます`
      );
      return;
    }

    // 判定に不要な API 呼び出しは省く（保護ブランチ・コンフリクトは CI を見ずに解除、CI 失敗は遅れを見ずに解除）
    const needsCi = !isProtectedHead(pr) && pr.mergeable !== 'CONFLICTING';
    const ci = summarizeRuns(
      needsCi ? await api.listWorkflowRuns(pr.headRefOid) : []
    );
    const behindBy =
      needsCi && ci.state !== 'failure'
        ? await api.behindBy(pr.baseRef.target.oid, pr.headRefOid)
        : 0;
    const decision = decideAction({ pr, ci, behindBy, now });
    core.info(
      `${base} の先頭 #${pr.number}: ${decision.action}（${decision.reason}）`
    );

    if (decision.action === 'disable') {
      await disable(pr, decision.reason, decision.detail);
      continue;
    }
    if (decision.action === 'update') {
      if ((await updateBranch(ctx, pr, disable)) === 'next') continue;
      return;
    }
    // wait: 2 件目以降には触らない
    return;
  }
}

async function run({
  github,
  appGithub,
  context,
  core,
  api,
  sleep = defaultSleep,
  now = Date.now(),
}) {
  const { owner, repo } = context.repo;
  api = api || createApi({ github, appGithub, owner, repo });
  const ctx = { api, core, sleep, now, errors: [] };

  const queues = buildQueues(await api.listOpenPullRequests());
  if (queues.size === 0) {
    core.info('auto-merge 待ちの PR はありません');
    return;
  }

  for (const [base, queue] of queues) {
    core.startGroup(`${base}（${queue.length} 件）`);
    try {
      await processQueue(ctx, base, queue);
    } catch (error) {
      // 1 つの base の失敗で他の base を止めない
      core.error(
        `${base} の処理に失敗しました: ${error.stack || error.message}`
      );
      ctx.errors.push(base);
    } finally {
      core.endGroup();
    }
  }
  if (ctx.errors.length > 0) {
    core.setFailed(`処理に失敗した対象: ${ctx.errors.join(', ')}`);
  }
}

module.exports = run;
module.exports._internal = {
  REQUIRED_WORKFLOW_FILES,
  WAIT_TIMEOUT_MS,
  UPDATE_BRANCH_RETRY,
  buildQueues,
  isProtectedHead,
  summarizeRuns,
  waitStartedAt,
  decideAction,
  buildComment,
};
