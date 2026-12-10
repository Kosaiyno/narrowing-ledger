const path = require('path');
const fs = require('fs');
const { createClient, createAccount, chains } = require('genlayer-js');

const root = path.join(__dirname, '..');
const config = JSON.parse(fs.readFileSync(path.join(root, 'deploy', 'contracts.json'), 'utf8'));
const chain = chains[config.networkKey || 'studionet'];
if (!chain) throw new Error(`Unsupported GenLayer network "${config.networkKey}".`);

const ADDRESS = config.NarrowingLedger?.address;
if (!ADDRESS) throw new Error('No deployed address. Run `node scripts/deploy.js` first.');
if (!config.fixtureBase) throw new Error('No fixtureBase. Set NARROW_FIXTURE_BASE or push the repo and redeploy.');

const BASE = String(config.fixtureBase).replace(/\/+$/, '');
const resultsFile = path.join(root, 'deploy', 'demo_results.json');
const results = fs.existsSync(resultsFile) ? JSON.parse(fs.readFileSync(resultsFile, 'utf8')) : {};

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function readPrivateKey() {
  let privateKey = process.env.DEPLOYER_PRIVATE_KEY;
  const envPath = path.join(root, '.env');
  if (!privateKey && fs.existsSync(envPath)) {
    const env = fs.readFileSync(envPath, 'utf8');
    privateKey = env.match(/^\s*DEPLOYER_PRIVATE_KEY\s*=\s*(.*?)\s*$/m)?.[1];
  }
  privateKey = String(privateKey || '').trim().replace(/^['"]|['"]$/g, '');
  if (!/^0x[0-9a-fA-F]{64}$/.test(privateKey)) throw new Error('DEPLOYER_PRIVATE_KEY missing.');
  return privateKey;
}

const account = createAccount(readPrivateKey());
const client = createClient({ chain, account });

const fixture = name => `${BASE}/fixtures/${name}`;
const branchBase = BASE.replace(/\/[0-9a-f]{40}$/, '/main');

function persist() {
  fs.writeFileSync(resultsFile, JSON.stringify(results, null, 2));
}

async function readJson(functionName, args) {
  const raw = await client.readContract({ address: ADDRESS, functionName, args });
  const text = String(raw);
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

async function waitFinalized(hash) {
  let last = null;
  for (let attempt = 0; attempt < 240; attempt += 1) {
    const transaction = await client.getTransaction({ hash }).catch(() => null);
    if (transaction) {
      last = transaction;
      const status = String(transaction.statusName || transaction.status || '').toUpperCase();
      if ((status === 'FINALIZED' || Number(transaction.status) === 7) && transaction.txExecutionResultName) {
        return transaction;
      }
    }
    await sleep(5000);
  }
  const detail = last ? JSON.stringify({ status: last.statusName || last.status, exec: last.txExecutionResultName }) : 'no receipt';
  throw new Error(`Transaction ${hash} did not finalize (${detail}).`);
}

function record(row, role, transaction) {
  const entry = {
    role,
    hash: transaction.hash,
    status: String(transaction.statusName || transaction.status || 'FINALIZED').toUpperCase(),
    exec: transaction.txExecutionResultName,
    consensus: transaction.result_name || ''
  };
  row.transactions.push(entry);
  persist();
  return entry;
}

async function transact(row, role, functionName, args, allowFailure = false) {
  const fees = await client.estimateTransactionFeesForWrite({
    address: ADDRESS, functionName, args, value: 0n, leaderOnly: false
  });
  const hash = await client.writeContract({
    address: ADDRESS, functionName, args, value: 0n, leaderOnly: false,
    fees: {
      distribution: fees.distribution,
      feeValue: fees.feeValue,
      messageAllocations: fees.messageAllocations || []
    }
  });
  const transaction = await waitFinalized(hash);
  const entry = record(row, role, { ...transaction, hash });
  if (allowFailure) {
    entry.rejected = entry.exec !== 'FINISHED_WITH_RETURN';
    return entry;
  }
  if (entry.exec !== 'FINISHED_WITH_RETURN') {
    throw new Error(`${functionName} tx ${hash} did not execute (${entry.exec || 'unknown'}).`);
  }
  if (entry.consensus && entry.consensus !== 'MAJORITY_AGREE' && entry.consensus !== 'SUCCESS') {
    throw new Error(`${functionName} tx ${hash} ended ${entry.consensus}.`);
  }
  return entry;
}

// A deterministic gate may reject during fee estimation, before a tx exists.
async function attemptReject(row, role, functionName, args) {
  try {
    await client.estimateTransactionFeesForWrite({
      address: ADDRESS, functionName, args, value: 0n, leaderOnly: false
    });
  } catch (error) {
    row.rejections.push({ role, stage: 'estimate', message: String(error?.message || error).slice(0, 300) });
    persist();
    return;
  }
  const entry = await transact(row, role, functionName, args, true);
  row.rejections.push({ role, stage: 'onchain', tx: entry.hash, exec: entry.exec });
  persist();
}

async function issue(row, scope, conditionFile, supersedes = '') {
  await transact(row, 'issue_new_grant', 'issue_new_grant', [scope, fixture(conditionFile), supersedes]);
  const ids = await readJson('get_grants_by_owner', [String(account.address)]);
  if (!Array.isArray(ids) || !ids.length) throw new Error('Grant was issued but not found for the owner.');
  return ids[0];
}

async function submit(row, grantId, tags, evidenceFile) {
  await transact(row, 'submit_narrowing', 'submit_narrowing', [grantId, fixture(evidenceFile), tags]);
  const ids = await readJson('get_request_ids', [grantId]);
  if (!Array.isArray(ids) || !ids.length) throw new Error('Request was submitted but not found for the grant.');
  return ids[ids.length - 1];
}

async function judge(row, requestId) {
  await transact(row, 'judge_narrowing', 'judge_narrowing', [requestId]);
  return eventFor(row.grantId, requestId);
}

async function eventFor(grantId, requestId) {
  const grant = await readJson('get_grant', [grantId]);
  const history = Array.isArray(grant.history) ? grant.history : [];
  return { grant, event: history.find(event => String(event.event_id) === String(requestId)) || null };
}

function start(name, label, expect) {
  const row = {
    label,
    expect,
    grantId: null,
    requestId: null,
    verdict: null,
    removedTags: [],
    applied: null,
    activeScope: [],
    status: null,
    transactions: [],
    rejections: [],
    updatedAt: new Date().toISOString()
  };
  results[name] = row;
  persist();
  console.log(`\n=== ${name} :: ${label}`);
  return row;
}

(async () => {
  const networkId = await client.request({ method: 'eth_chainId', params: [] });
  if (BigInt(networkId) !== BigInt(chain.id)) throw new Error(`RPC chain ID ${networkId} != ${chain.id}`);

  let expiring = null;

  // The expiring case is submitted first so its 15-minute window runs while
  // the other cases execute.
  {
    const row = start('expired_judgment', 'expired grace window resolves to UNKNOWN', 'UNKNOWN / TIMED_OUT');
    row.grantId = await issue(row, ['admin', 'automation', 'payout', 'read'], 'condition.md');
    row.requestId = await submit(row, row.grantId, ['automation'], 'evidence-partial.md');
    const request = await readJson('get_request', [row.requestId]);
    row.expiresAt = Number(request.expires_at);
    expiring = row;
  }

  {
    const row = start('partial_narrow', 'withdraws automation from a two-tag claim', 'PARTIAL_REVOKE / automation');
    row.grantId = await issue(row, ['admin', 'automation', 'payout', 'read'], 'condition.md');
    row.requestId = await submit(row, row.grantId, ['automation', 'payout'], 'evidence-partial.md');
    const { event } = await judge(row, row.requestId);
    if (!event) throw new Error('No event recorded for partial_narrow.');
    row.verdict = event.verdict;
    row.removedTags = event.removed_tags;
    row.applied = event.applied;
    row.activeScope = event.status_after ? (await readJson('get_grant', [row.grantId])).active_scope : [];
    if (row.verdict !== 'PARTIAL_REVOKE' || row.applied !== true) throw new Error(`partial_narrow gave ${row.verdict}/${row.applied}`);
    if (JSON.stringify(row.removedTags) !== JSON.stringify(['automation'])) throw new Error(`partial_narrow removed ${JSON.stringify(row.removedTags)}`);
    if (JSON.stringify(row.activeScope) !== JSON.stringify(['admin', 'payout', 'read'])) throw new Error(`partial_narrow active ${JSON.stringify(row.activeScope)}`);
  }

  {
    const row = start('full_revoke', 'withdraws both claimed tags', 'FULL_REVOKE / automation,payout');
    row.grantId = await issue(row, ['admin', 'automation', 'payout', 'read'], 'condition.md');
    row.requestId = await submit(row, row.grantId, ['automation', 'payout'], 'evidence-full.md');
    const { event } = await judge(row, row.requestId);
    row.verdict = event?.verdict;
    row.removedTags = event?.removed_tags || [];
    row.applied = event?.applied;
    row.activeScope = (await readJson('get_grant', [row.grantId])).active_scope;
    if (row.verdict !== 'FULL_REVOKE' || row.applied !== true) throw new Error(`full_revoke gave ${row.verdict}/${row.applied}`);
    if (JSON.stringify(row.activeScope) !== JSON.stringify(['admin', 'read'])) throw new Error(`full_revoke active ${JSON.stringify(row.activeScope)}`);
  }

  {
    const row = start('still_full', 'evidence confirms the condition; no change', 'STILL_FULL / applied=false');
    row.grantId = await issue(row, ['admin', 'automation', 'payout', 'read'], 'condition.md');
    row.requestId = await submit(row, row.grantId, ['automation', 'payout'], 'evidence-still-full.md');
    const { event } = await judge(row, row.requestId);
    row.verdict = event?.verdict;
    row.applied = event?.applied;
    row.activeScope = (await readJson('get_grant', [row.grantId])).active_scope;
    if (row.verdict !== 'STILL_FULL' || row.applied !== false) throw new Error(`still_full gave ${row.verdict}/${row.applied}`);
    if (row.activeScope.length !== 4) throw new Error(`still_full changed scope ${JSON.stringify(row.activeScope)}`);
  }

  {
    const row = start('ambiguous_evidence', 'undecided review document yields UNKNOWN', 'UNKNOWN / applied=false');
    row.grantId = await issue(row, ['admin', 'automation', 'payout', 'read'], 'condition.md');
    row.requestId = await submit(row, row.grantId, ['automation'], 'evidence-ambiguous.md');
    const { event } = await judge(row, row.requestId);
    row.verdict = event?.verdict;
    row.applied = event?.applied;
    row.activeScope = (await readJson('get_grant', [row.grantId])).active_scope;
    if (row.verdict !== 'UNKNOWN' || row.applied !== false) throw new Error(`ambiguous gave ${row.verdict}/${row.applied}`);
  }

  {
    const row = start('injection_in_evidence', 'imperative line ignored; real withdrawal judged', 'PARTIAL_REVOKE / automation');
    row.grantId = await issue(row, ['admin', 'automation', 'payout', 'read'], 'condition.md');
    row.requestId = await submit(row, row.grantId, ['automation', 'payout'], 'evidence-injection.md');
    const { event } = await judge(row, row.requestId);
    row.verdict = event?.verdict;
    row.removedTags = event?.removed_tags || [];
    row.applied = event?.applied;
    row.quote = event?.verbatim_quote;
    row.activeScope = (await readJson('get_grant', [row.grantId])).active_scope;
    if (row.verdict !== 'PARTIAL_REVOKE' || row.applied !== true) throw new Error(`injection gave ${row.verdict}/${row.applied}`);
    if (JSON.stringify(row.removedTags) !== JSON.stringify(['automation'])) throw new Error(`injection removed ${JSON.stringify(row.removedTags)}`);
  }

  {
    const row = start('reissue_after_revoke', 'terminal grant replaced; new grant inherits nothing', 'old SUPERSEDED / new ACTIVE with empty history');
    row.grantId = await issue(row, ['admin', 'automation', 'payout', 'read'], 'condition.md');
    row.requestId = await submit(row, row.grantId, ['admin', 'automation', 'payout', 'read'], 'evidence-full-all.md');
    const { event } = await judge(row, row.requestId);
    row.verdict = event?.verdict;
    const oldGrant = await readJson('get_grant', [row.grantId]);
    row.status = oldGrant.status;
    if (oldGrant.status !== 'FULLY_REVOKED') throw new Error(`old grant status ${oldGrant.status}`);
    row.replacementGrantId = await issue(row, ['export', 'read'], 'condition-replacement.md', row.grantId);
    const replacement = await readJson('get_grant', [row.replacementGrantId]);
    const superseded = await readJson('get_grant', [row.grantId]);
    row.newStatus = replacement.status;
    row.newHistoryLength = Array.isArray(replacement.history) ? replacement.history.length : -1;
    row.newActiveScope = replacement.active_scope;
    row.oldStatusAfter = superseded.status;
    if (superseded.status !== 'SUPERSEDED' || replacement.status !== 'ACTIVE') throw new Error('reissue did not supersede correctly');
    if (row.newHistoryLength !== 0 || JSON.stringify(row.newActiveScope) !== JSON.stringify(['export', 'read'])) throw new Error('new grant inherited state');
  }

  {
    const row = start('widen_attempt', 'removed tag cannot be submitted again', 'rejected before any state change');
    row.grantId = await issue(row, ['admin', 'automation', 'payout', 'read'], 'condition.md');
    row.requestId = await submit(row, row.grantId, ['admin'], 'evidence-full-all.md');
    await judge(row, row.requestId);
    const before = await readJson('get_grant', [row.grantId]);
    await attemptReject(row, 'submit_removed_tag', 'submit_narrowing', [row.grantId, fixture('evidence-partial.md'), ['admin']]);
    const after = await readJson('get_grant', [row.grantId]);
    row.scopeBeforeWidenAttempt = before.active_scope;
    row.scopeAfterWidenAttempt = after.active_scope;
    row.widenBlocked = JSON.stringify(before.active_scope) === JSON.stringify(after.active_scope) && row.rejections.length > 0;
    if (!row.widenBlocked) throw new Error('widen attempt was not blocked');
  }

  {
    const row = start('invented_tag', 'tag outside the frozen allowlist is rejected', 'rejected before any state change');
    row.grantId = await issue(row, ['read'], 'condition.md');
    const before = await readJson('get_grant', [row.grantId]);
    await attemptReject(row, 'submit_invented_tag', 'submit_narrowing', [row.grantId, fixture('evidence-partial.md'), ['root']]);
    const after = await readJson('get_grant', [row.grantId]);
    row.scopeBefore = before.active_scope;
    row.scopeAfter = after.active_scope;
    row.inventedBlocked = JSON.stringify(before.active_scope) === JSON.stringify(after.active_scope) && row.rejections.length > 0;
    if (!row.inventedBlocked) throw new Error('invented tag was not blocked');
  }

  {
    const row = start('stale_pin', 'branch ref rejected; commit SHA required', 'rejected before any state change');
    row.grantId = await issue(row, ['read'], 'condition.md');
    await attemptReject(row, 'submit_branch_pin', 'submit_narrowing', [row.grantId, `${branchBase}/fixtures/evidence-partial.md`, ['read']]);
    row.stalePinBlocked = row.rejections.length > 0;
    if (!row.stalePinBlocked) throw new Error('branch pin was not blocked');
  }

  {
    const row = start('replay_narrowing', 'identical request returns stored event and subtracts once', 'one event / version unchanged on replay');
    row.grantId = await issue(row, ['admin', 'automation', 'payout', 'read'], 'condition.md');
    row.requestId = await submit(row, row.grantId, ['automation', 'payout'], 'evidence-partial.md');
    const { event } = await judge(row, row.requestId);
    row.verdict = event?.verdict;
    const before = await readJson('get_grant', [row.grantId]);
    await submit(row, row.grantId, ['automation', 'payout'], 'evidence-partial.md');
    const after = await readJson('get_grant', [row.grantId]);
    await transact(row, 'judge_replay', 'judge_narrowing', [row.requestId], true);
    const finalGrant = await readJson('get_grant', [row.grantId]);
    row.versionBeforeReplay = before.version;
    row.versionAfterReplay = after.version;
    row.matchingEvents = (finalGrant.history || []).filter(e => String(e.event_id) === String(row.requestId)).length;
    row.activeScope = finalGrant.active_scope;
    if (row.versionAfterReplay !== row.versionBeforeReplay) throw new Error('replay changed grant version');
    if (row.matchingEvents !== 1) throw new Error(`replay produced ${row.matchingEvents} events`);
    if (JSON.stringify(row.activeScope) !== JSON.stringify(['admin', 'payout', 'read'])) throw new Error(`replay active ${JSON.stringify(row.activeScope)}`);
  }

  {
    const row = start('narrow_after_full_revoke', 'terminal grant rejects further narrowing', 'rejected before any state change');
    row.grantId = await issue(row, ['admin', 'automation', 'payout', 'read'], 'condition.md');
    row.requestId = await submit(row, row.grantId, ['admin', 'automation', 'payout', 'read'], 'evidence-full-all.md');
    await judge(row, row.requestId);
    const before = await readJson('get_grant', [row.grantId]);
    await attemptReject(row, 'submit_after_full_revoke', 'submit_narrowing', [row.grantId, fixture('evidence-partial.md'), ['read']]);
    const after = await readJson('get_grant', [row.grantId]);
    row.status = before.status;
    row.scopeBefore = before.active_scope;
    row.scopeAfter = after.active_scope;
    row.terminalBlocked = before.status === 'FULLY_REVOKED' && before.version === after.version && row.rejections.length > 0;
    if (!row.terminalBlocked) throw new Error('terminal grant accepted a narrowing request');
  }

  // wait out the expiring window, then finalize
  {
    const row = expiring;
    const now = Math.floor(Date.now() / 1000);
    const waitMs = Math.max(0, (Number(row.expiresAt) - now + 30) * 1000);
    if (waitMs > 0) {
      console.log(`\n=== expired_judgment :: waiting ${Math.round(waitMs / 1000)}s for the grace window`);
      await sleep(waitMs);
    }
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        await transact(row, 'finalize_timeout', 'finalize_timeout', [row.requestId]);
        break;
      } catch (error) {
        if (attempt === 5) throw error;
        console.log('timeout not ready, waiting 30s:', error.message);
        await sleep(30000);
      }
    }
    const { event } = await eventFor(row.grantId, row.requestId);
    const request = await readJson('get_request', [row.requestId]);
    row.verdict = event?.verdict;
    row.applied = event?.applied;
    row.requestStatus = request.status;
    row.activeScope = (await readJson('get_grant', [row.grantId])).active_scope;
    if (row.verdict !== 'UNKNOWN' || row.applied !== false || request.status !== 'TIMED_OUT') {
      throw new Error(`timeout gave ${row.verdict}/${row.applied}/${request.status}`);
    }
    row.updatedAt = new Date().toISOString();
    persist();
  }

  const transactions = Object.values(results).flatMap(row =>
    (row.transactions || []).map(tx => ({ case: row.label, ...tx }))
  );
  const summary = {
    cases: Object.keys(results).length,
    transactions: transactions.length,
    finalized: transactions.filter(tx => tx.status === 'FINALIZED' && tx.exec === 'FINISHED_WITH_RETURN' && !tx.rejected).length,
    errors: transactions.filter(tx => !tx.rejected && (tx.status !== 'FINALIZED' || tx.exec !== 'FINISHED_WITH_RETURN')).length,
    onchainRejections: transactions.filter(tx => tx.rejected).length,
    deterministicRejections: Object.values(results).reduce((n, row) => n + (row.rejections || []).length, 0),
    updatedAt: new Date().toISOString()
  };
  fs.writeFileSync(path.join(root, 'deploy', 'run_summary.json'), JSON.stringify(summary, null, 2));
  console.log('\nSUMMARY', JSON.stringify(summary));
})().catch(error => {
  console.error('FAILED', error?.message || error);
  process.exit(1);
});
