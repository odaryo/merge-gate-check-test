// 実行: node --test .github/scripts/pr-auto-update.test.cjs
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const run = require('./pr-auto-update.cjs');
const {
  REQUIRED_WORKFLOW_FILES,
  UPDATE_BRANCH_RETRY,
  buildQueues,
  summarizeRuns,
  decideAction,
  buildComment,
} = run._internal;

const NOW = Date.parse('2026-11-18T03:00:00Z');
const minutesAgo = (m) => new Date(NOW - m * 60 * 1000).toISOString();

function makePr(overrides = {}) {
  return {
    id: `PR_${overrides.number ?? 1}`,
    number: 1,
    url: 'https://example.com/pr/1',
    isDraft: false,
    isCrossRepository: false,
    baseRefName: 'feature/KP2-A/sprint99',
    headRefName: 'kp2-1/task',
    headRefOid: 'head1',
    mergeable: 'MERGEABLE',
    reviewDecision: 'APPROVED',
    autoMergeRequest: { enabledAt: minutesAgo(10) },
    baseRef: { target: { oid: 'base1' } },
    commits: { nodes: [{ commit: { committedDate: minutesAgo(10) } }] },
    state: 'OPEN',
    ...overrides,
  };
}

function makeRun(file, overrides = {}) {
  return {
    id: 1,
    name: file,
    path: `.github/workflows/${file}`,
    status: 'completed',
    conclusion: 'success',
    created_at: minutesAgo(5),
    run_started_at: minutesAgo(5),
    html_url: `https://example.com/runs/${file}`,
    ...overrides,
  };
}

const greenRuns = () => REQUIRED_WORKFLOW_FILES.map((f) => makeRun(f));

function makeCore() {
  const logs = [];
  return {
    logs,
    failed: null,
    info: (m) => logs.push(m),
    error: (m) => logs.push(`ERROR ${m}`),
    startGroup: () => {},
    endGroup: () => {},
    setFailed(m) {
      this.failed = m;
    },
  };
}

function httpError(status, message = `HTTP ${status}`) {
  return Object.assign(new Error(message), { status });
}

/**
 * API のモック。prs: 一覧、runsBySha / behindBySha: 判定材料、updateBranch: 挙動を差し替える関数。
 * update-branch が例外を投げなければ、その後の既定の getPullRequest は新しい head を返す
 */
function makeApi({
  prs,
  runsBySha = {},
  behindBySha = {},
  updateBranch,
  getPullRequest,
}) {
  const calls = { updateBranch: [], disable: [] };
  const byNumber = new Map(prs.map((p) => [p.number, p]));
  const updated = new Set();
  return {
    calls,
    listOpenPullRequests: async () => prs,
    getPullRequest:
      getPullRequest ||
      (async (n) => {
        const pr = byNumber.get(n);
        return updated.has(n)
          ? { ...pr, headRefOid: `${pr.headRefOid}-updated` }
          : pr;
      }),
    listWorkflowRuns: async (sha) => runsBySha[sha] ?? greenRuns(),
    behindBy: async (_base, head) => behindBySha[head] ?? 0,
    updateBranch: async (n, sha) => {
      calls.updateBranch.push(n);
      const result = updateBranch
        ? await updateBranch(n, sha, calls.updateBranch.length)
        : { status: 202 };
      updated.add(n);
      return result;
    },
    disableAutoMerge: async (pr, body) => {
      calls.disable.push({ number: pr.number, body });
      if (disableAutoMerge) await disableAutoMerge(pr);
    },
  };
}

const runWith = (api) =>
  run({
    api,
    core: makeCore(),
    context: { repo: { owner: 'o', repo: 'r' } },
    sleep: async () => {},
    now: NOW,
  });

// ---------------------------------------------------------------------------

test('buildQueues: auto-merge 有効・非 draft・feature/** の base だけを、有効化の古い順に並べる', () => {
  const queues = buildQueues([
    makePr({ number: 1, autoMergeRequest: { enabledAt: minutesAgo(5) } }),
    makePr({ number: 2, autoMergeRequest: { enabledAt: minutesAgo(30) } }),
    makePr({ number: 3, autoMergeRequest: null }),
    makePr({ number: 4, isDraft: true }),
    makePr({
      number: 5,
      baseRefName: 'main',
      headRefName: 'feature/KP2-A/sprint99',
    }),
    makePr({ number: 6, baseRefName: 'feature/KP2-B/sprint99' }),
  ]);
  assert.deepEqual(
    [...queues.keys()],
    ['feature/KP2-A/sprint99', 'feature/KP2-B/sprint99']
  );
  assert.deepEqual(
    queues.get('feature/KP2-A/sprint99').map((p) => p.number),
    [2, 1]
  );
});

test('buildQueues: head が main の PR（main → sprint）は対象外', () => {
  const queues = buildQueues([makePr({ number: 1, headRefName: 'main' })]);
  assert.equal(queues.size, 0);
});

test('summarizeRuns: ワークフローごとに最新の run だけで判定する', () => {
  const runs = [
    makeRun('backend-dev-test.yml', {
      id: 1,
      conclusion: 'failure',
      created_at: minutesAgo(20),
    }),
    makeRun('backend-dev-test.yml', {
      id: 2,
      conclusion: 'success',
      created_at: minutesAgo(10),
    }),
    ...greenRuns().filter((r) => r.name !== 'backend-dev-test.yml'),
  ];
  assert.equal(summarizeRuns(runs).state, 'success');
});

test('summarizeRuns: 古い run の Re-run 失敗は最新 run の結果を上書きしない', () => {
  const runs = [
    makeRun('backend-dev-test.yml', {
      id: 1,
      conclusion: 'failure',
      created_at: minutesAgo(20),
      run_started_at: minutesAgo(1),
    }),
    makeRun('backend-dev-test.yml', { id: 2, created_at: minutesAgo(10) }),
    ...greenRuns().filter((r) => r.name !== 'backend-dev-test.yml'),
  ];
  assert.equal(summarizeRuns(runs).state, 'success');
});

test('summarizeRuns: run がまだないワークフローは実行中として扱う', () => {
  const ci = summarizeRuns(greenRuns().slice(1));
  assert.equal(ci.state, 'running');
  assert.deepEqual(ci.pending, [REQUIRED_WORKFLOW_FILES[0]]);
});

test('summarizeRuns: 実行中の run がある', () => {
  const runs = greenRuns();
  runs[0] = makeRun(REQUIRED_WORKFLOW_FILES[0], {
    status: 'in_progress',
    conclusion: null,
  });
  assert.equal(summarizeRuns(runs).state, 'running');
});

test('summarizeRuns: cancelled / timed_out / action_required は失敗、失敗は実行中より優先', () => {
  for (const conclusion of [
    'failure',
    'cancelled',
    'timed_out',
    'action_required',
    'startup_failure',
  ]) {
    const runs = greenRuns();
    runs[0] = makeRun(REQUIRED_WORKFLOW_FILES[0], { conclusion });
    runs[1] = makeRun(REQUIRED_WORKFLOW_FILES[1], {
      status: 'queued',
      conclusion: null,
    });
    assert.equal(summarizeRuns(runs).state, 'failure', conclusion);
  }
});

test('summarizeRuns: 必須でないワークフローの run は無視する', () => {
  const runs = [
    ...greenRuns(),
    makeRun('front-dev-vrt.yml', { conclusion: 'failure' }),
  ];
  assert.equal(summarizeRuns(runs).state, 'success');
});

test('decideAction: 上から順に判定する', () => {
  const green = summarizeRuns(greenRuns());
  const failing = summarizeRuns([
    makeRun(REQUIRED_WORKFLOW_FILES[0], { conclusion: 'failure' }),
  ]);
  const running = summarizeRuns([]);
  const d = (pr, ci, behindBy = 0) =>
    decideAction({ pr, ci, behindBy, now: NOW }).reason;

  assert.equal(
    d(makePr({ headRefName: 'feature/KP2-Z/foo' }), green),
    'protected-head'
  );
  assert.equal(d(makePr({ isCrossRepository: true }), green), 'protected-head');
  assert.equal(d(makePr({ mergeable: 'CONFLICTING' }), failing, 3), 'conflict');
  assert.equal(d(makePr(), failing, 3), 'ci-failure');
  assert.equal(d(makePr(), running, 3), 'behind');
  assert.equal(d(makePr(), green, 1), 'behind');
  assert.equal(d(makePr(), running), 'ci-running');
  assert.equal(d(makePr(), green), 'waiting-merge');
});

test('decideAction: 同じ head のまま 60 分を超えたら解除する', () => {
  const old = minutesAgo(61);
  const pr = makePr({
    autoMergeRequest: { enabledAt: old },
    commits: { nodes: [{ commit: { committedDate: old } }] },
  });
  const ci = summarizeRuns(
    greenRuns().map((r) => ({ ...r, created_at: old, run_started_at: old }))
  );
  assert.equal(
    decideAction({ pr, ci, behindBy: 0, now: NOW }).reason,
    'timeout'
  );
});

test('decideAction: auto-merge を有効にし直すと待ち時間を数え直す', () => {
  const old = minutesAgo(120);
  const pr = makePr({
    autoMergeRequest: { enabledAt: minutesAgo(1) },
    commits: { nodes: [{ commit: { committedDate: old } }] },
  });
  const ci = summarizeRuns(
    greenRuns().map((r) => ({ ...r, created_at: old, run_started_at: old }))
  );
  assert.equal(decideAction({ pr, ci, behindBy: 0, now: NOW }).action, 'wait');
});

test('decideAction: Re-run の開始時刻から待ち時間を数える', () => {
  const old = minutesAgo(120);
  const pr = makePr({
    autoMergeRequest: { enabledAt: old },
    commits: { nodes: [{ commit: { committedDate: old } }] },
  });
  const runs = greenRuns().map((r) => ({
    ...r,
    created_at: old,
    run_started_at: old,
  }));
  runs[0] = {
    ...runs[0],
    status: 'in_progress',
    conclusion: null,
    run_started_at: minutesAgo(2),
  };
  assert.equal(
    decideAction({ pr, ci: summarizeRuns(runs), behindBy: 0, now: NOW }).reason,
    'ci-running'
  );
});

test('buildComment: 解除理由ごとにマーカー付きのコメントを作る', () => {
  for (const reason of [
    'protected-head',
    'conflict',
    'ci-failure',
    'timeout',
    'update-forbidden',
    'update-failed',
  ]) {
    assert.match(
      buildComment(reason, { failed: [makeRun('backend-dev-test.yml')] }),
      /<!-- pr-auto-update -->/
    );
  }
});

// ---------------------------------------------------------------------------
// 待ち行列の処理

test('run: 遅れている先頭の PR だけ update-branch し、2 件目以降には触らない', async () => {
  const prs = [
    makePr({
      number: 1,
      headRefOid: 'h1',
      autoMergeRequest: { enabledAt: minutesAgo(30) },
    }),
    makePr({
      number: 2,
      headRefOid: 'h2',
      autoMergeRequest: { enabledAt: minutesAgo(20) },
    }),
  ];
  const api = makeApi({
    prs,
    behindBySha: { h1: 2, h2: 2 },
    // update-branch 後の取り直しで head が変わる
    getPullRequest: async (n) => ({ ...prs[n - 1], headRefOid: 'new' }),
  });
  await runWith(api);
  assert.deepEqual(api.calls.updateBranch, [1]);
  assert.deepEqual(api.calls.disable, []);
});

test('run: 未承認の PR は飛ばし、次の承認済み PR を先頭として扱う', async () => {
  const prs = [
    makePr({
      number: 1,
      headRefOid: 'h1',
      reviewDecision: 'REVIEW_REQUIRED',
      autoMergeRequest: { enabledAt: minutesAgo(30) },
    }),
    makePr({
      number: 2,
      headRefOid: 'h2',
      autoMergeRequest: { enabledAt: minutesAgo(20) },
    }),
  ];
  const api = makeApi({ prs, behindBySha: { h1: 1, h2: 1 } });
  await runWith(api);
  assert.deepEqual(api.calls.updateBranch, [2]);
});

test('run: コンフリクト・CI 失敗の PR は解除して次の PR に進む', async () => {
  const prs = [
    makePr({
      number: 1,
      headRefOid: 'h1',
      mergeable: 'CONFLICTING',
      autoMergeRequest: { enabledAt: minutesAgo(30) },
    }),
    makePr({
      number: 2,
      headRefOid: 'h2',
      autoMergeRequest: { enabledAt: minutesAgo(20) },
    }),
    makePr({
      number: 3,
      headRefOid: 'h3',
      autoMergeRequest: { enabledAt: minutesAgo(10) },
    }),
  ];
  const api = makeApi({
    prs,
    runsBySha: {
      h2: [makeRun(REQUIRED_WORKFLOW_FILES[0], { conclusion: 'failure' })],
    },
    behindBySha: { h3: 1 },
  });
  await runWith(api);
  assert.deepEqual(
    api.calls.disable.map((d) => d.number),
    [1, 2]
  );
  assert.deepEqual(api.calls.updateBranch, [3]);
});

test('run: CI 実行中の先頭 PR は待ち、後ろの PR には触らない', async () => {
  const prs = [
    makePr({
      number: 1,
      headRefOid: 'h1',
      autoMergeRequest: { enabledAt: minutesAgo(30) },
    }),
    makePr({
      number: 2,
      headRefOid: 'h2',
      autoMergeRequest: { enabledAt: minutesAgo(20) },
    }),
  ];
  const api = makeApi({ prs, runsBySha: { h1: [] }, behindBySha: { h2: 1 } });
  await runWith(api);
  assert.deepEqual(api.calls.updateBranch, []);
  assert.deepEqual(api.calls.disable, []);
});

test('run: mergeable が UNKNOWN のまま確定しなければ何もしない', async () => {
  const prs = [
    makePr({ number: 1, mergeable: 'UNKNOWN' }),
    makePr({ number: 2, headRefOid: 'h2' }),
  ];
  const api = makeApi({ prs, behindBySha: { h2: 1 } });
  await runWith(api);
  assert.deepEqual(api.calls.updateBranch, []);
  assert.deepEqual(api.calls.disable, []);
});

test('run: update-branch が 403 なら解除して次の PR に進む', async () => {
  const prs = [
    makePr({
      number: 1,
      headRefOid: 'h1',
      autoMergeRequest: { enabledAt: minutesAgo(30) },
    }),
    makePr({
      number: 2,
      headRefOid: 'h2',
      autoMergeRequest: { enabledAt: minutesAgo(20) },
    }),
  ];
  const api = makeApi({
    prs,
    behindBySha: { h1: 1, h2: 1 },
    updateBranch: async (n) => {
      if (n === 1)
        throw httpError(403, 'Resource not accessible by integration');
      return { status: 202 };
    },
  });
  await runWith(api);
  assert.deepEqual(
    api.calls.disable.map((d) => d.number),
    [1]
  );
  assert.match(api.calls.disable[0].body, /403/);
  assert.deepEqual(api.calls.updateBranch, [1, 2]);
});

test(`run: update-branch の 422 が ${UPDATE_BRANCH_RETRY.attempts} 回続いたら解除する`, async () => {
  const prs = [makePr({ number: 1, headRefOid: 'h1' })];
  const api = makeApi({
    prs,
    behindBySha: { h1: 1 },
    updateBranch: async () => {
      throw httpError(422, 'merge conflict between base and head');
    },
  });
  await runWith(api);
  assert.equal(api.calls.updateBranch.length, UPDATE_BRANCH_RETRY.attempts);
  assert.deepEqual(
    api.calls.disable.map((d) => d.number),
    [1]
  );
});

test('run: 422 の後に head が変わっていれば何もしない', async () => {
  const prs = [makePr({ number: 1, headRefOid: 'h1' })];
  const api = makeApi({
    prs,
    behindBySha: { h1: 1 },
    getPullRequest: async () => ({ ...prs[0], headRefOid: 'other' }),
    updateBranch: async () => {
      throw httpError(422);
    },
  });
  await runWith(api);
  assert.equal(api.calls.updateBranch.length, 1);
  assert.deepEqual(api.calls.disable, []);
});

test('run: 422 の後にコンフリクトが分かれば解除する', async () => {
  const prs = [makePr({ number: 1, headRefOid: 'h1' })];
  const api = makeApi({
    prs,
    behindBySha: { h1: 1 },
    getPullRequest: async () => ({ ...prs[0], mergeable: 'CONFLICTING' }),
    updateBranch: async () => {
      throw httpError(422);
    },
  });
  await runWith(api);
  assert.equal(api.calls.updateBranch.length, 1);
  assert.match(api.calls.disable[0].body, /コンフリクト/);
});

test(`run: update-branch を受け付けても head が変わらないことが ${UPDATE_BRANCH_RETRY.attempts} 回続いたら解除して次の PR に進む`, async () => {
  const prs = [
    makePr({ number: 1, headRefOid: 'h1' }),
    makePr({
      number: 2,
      headRefOid: 'h2',
      autoMergeRequest: { enabledAt: minutesAgo(5) },
    }),
  ];
  const api = makeApi({
    prs,
    behindBySha: { h1: 1, h2: 1 },
    // #1 は受け付けられるが head が変わらない。#2 は通常どおり更新される
    getPullRequest: async (n) =>
      n === 1 ? prs[0] : { ...prs[1], headRefOid: 'h2-updated' },
  });
  await runWith(api);
  assert.deepEqual(api.calls.updateBranch, [
    ...Array(UPDATE_BRANCH_RETRY.attempts).fill(1),
    2,
  ]);
  assert.deepEqual(
    api.calls.disable.map((d) => d.number),
    [1]
  );
  assert.match(api.calls.disable[0].body, /head が更新されませんでした/);
});

test('run: head の更新を待ちきれなくても、その後に head が変わっていれば何もしない', async () => {
  const prs = [makePr({ number: 1, headRefOid: 'h1' })];
  let reads = 0;
  const api = makeApi({
    prs,
    behindBySha: { h1: 1 },
    // 待機中（12 回）は古い head、その後の確認で新しい head を返す
    getPullRequest: async () =>
      ++reads > 12 ? { ...prs[0], headRefOid: 'late' } : prs[0],
  });
  await runWith(api);
  assert.equal(api.calls.updateBranch.length, 1);
  assert.deepEqual(api.calls.disable, []);
});

test('run: 1 つの base で例外が出ても他の base は処理し、最後に失敗させる', async () => {
  const prs = [
    makePr({ number: 1, headRefOid: 'h1' }),
    makePr({
      number: 2,
      headRefOid: 'h2',
      baseRefName: 'feature/KP2-B/sprint99',
    }),
  ];
  const api = makeApi({
    prs,
    behindBySha: { h1: 1, h2: 1 },
    updateBranch: async (n) => {
      if (n === 1) throw httpError(500);
      return { status: 202 };
    },
  });
  const core = makeCore();
  await run({
    api,
    core,
    context: { repo: { owner: 'o', repo: 'r' } },
    sleep: async () => {},
    now: NOW,
  });
  assert.deepEqual(api.calls.updateBranch, [1, 2]);
  assert.match(core.failed, /feature\/KP2-A\/sprint99/);
});

test('run: auto-merge の解除に失敗しても次の PR に進み、最後に失敗させる', async () => {
  const prs = [
    makePr({
      number: 1,
      headRefOid: 'h1',
      mergeable: 'CONFLICTING',
      autoMergeRequest: { enabledAt: minutesAgo(30) },
    }),
    makePr({
      number: 2,
      headRefOid: 'h2',
      autoMergeRequest: { enabledAt: minutesAgo(20) },
    }),
  ];
  const api = makeApi({
    prs,
    behindBySha: { h2: 1 },
    disableAutoMerge: async () => {
      throw httpError(403, 'Resource not accessible by integration');
    },
  });
  const core = makeCore();
  await run({
    api,
    core,
    context: { repo: { owner: 'o', repo: 'r' } },
    sleep: async () => {},
    now: NOW,
  });
  assert.deepEqual(api.calls.updateBranch, [2]);
  assert.match(core.failed, /#1/);
});
