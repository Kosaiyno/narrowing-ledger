const path = require('path');
const fs = require('fs');
const { execSync } = require('child_process');
const { createClient, createAccount, chains } = require('genlayer-js');
const { formatUnits } = require('viem');

const root = path.join(__dirname, '..');
const configPath = path.join(root, 'deploy', 'contracts.json');
const existing = fs.existsSync(configPath)
  ? JSON.parse(fs.readFileSync(configPath, 'utf8'))
  : { networkKey: 'studionet', fixtureBase: '' };

const networkKey = process.env.GENLAYER_NETWORK || existing.networkKey || 'studionet';
const chain = chains[networkKey];
if (!chain) {
  throw new Error(`Unsupported GenLayer network "${networkKey}". Choose a network exported by genlayer-js.`);
}

const EXPLORER_URLS = {
  studionet: 'https://explorer-studio.genlayer.com',
  studioDevnet: 'https://explorer-studio-dev.genlayer.com',
  localnet: 'http://localhost:8080'
};
const explorerUrl = EXPLORER_URLS[networkKey] || '';

function git(args) {
  try {
    return execSync(`git ${args}`, { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return '';
  }
}

// Fixtures must be served from an immutable commit. Prefer an explicit base,
// otherwise derive raw.githubusercontent.com from origin + HEAD.
function fixtureBase() {
  if (process.env.NARROW_FIXTURE_BASE) {
    return process.env.NARROW_FIXTURE_BASE.replace(/\/+$/, '');
  }
  const remote = git('remote get-url origin');
  const head = git('rev-parse HEAD');
  const match = remote.match(/github\.com[:/]([^/]+)\/([^/.]+)(?:\.git)?$/);
  if (!match || !head) return existing.fixtureBase || '';
  return `https://raw.githubusercontent.com/${match[1]}/${match[2]}/${head}`;
}

function readPrivateKey() {
  let privateKey = process.env.DEPLOYER_PRIVATE_KEY;
  const envPath = path.join(root, '.env');
  if (!privateKey && fs.existsSync(envPath)) {
    const env = fs.readFileSync(envPath, 'utf8');
    privateKey = env.match(/^\s*DEPLOYER_PRIVATE_KEY\s*=\s*(.*?)\s*$/m)?.[1];
  }
  privateKey = String(privateKey || '').trim().replace(/^['"]|['"]$/g, '');
  if (!/^0x[0-9a-fA-F]{64}$/.test(privateKey)) {
    throw new Error('Set DEPLOYER_PRIVATE_KEY to a valid 32-byte key in the environment or root .env file.');
  }
  return privateKey;
}

const account = createAccount(readPrivateKey());
const client = createClient({ chain, account });

async function waitForSuccessfulTransaction(hash, label, allowFailure) {
  await client.waitForTransactionReceipt({ hash, waitUntil: 'finalized', retries: 60, interval: 5000 });
  const transaction = await client.getTransaction({ hash });
  const exec = transaction.txExecutionResultName;
  const result = transaction.result_name;
  if (!allowFailure && (exec !== 'FINISHED_WITH_RETURN' || (result && result !== 'MAJORITY_AGREE' && result !== 'SUCCESS'))) {
    throw new Error(`${label} did not execute successfully (${result || exec || 'unknown'}); tx ${hash}.`);
  }
  return transaction;
}

(async () => {
  const networkId = await client.request({ method: 'eth_chainId', params: [] });
  if (BigInt(networkId) !== BigInt(chain.id)) {
    throw new Error(`RPC chain ID ${networkId} does not match ${chain.name} (${chain.id}).`);
  }

  const source = fs.readFileSync(path.join(root, 'contracts', 'narrowing_ledger.py'), 'utf8');
  console.log(`Preflighting NarrowingLedger on ${chain.name} (${chain.id})...`);
  const fees = await client.estimateTransactionFees({
    account: account.address,
    code: source,
    args: [],
    leaderOnly: false
  });
  const balance = await client.getBalance({ address: account.address });
  if (BigInt(balance) < BigInt(fees.feeValue)) {
    throw new Error(
      `Insufficient GEN: ${formatUnits(balance, 18)} available, at least ${formatUnits(fees.feeValue, 18)} estimated. ` +
      `Fund deployer ${account.address}; no transaction was sent.`
    );
  }
  console.log(`Deployer ${account.address}: ${formatUnits(balance, 18)} GEN`);
  console.log(`Estimated creation fee: ${formatUnits(fees.feeValue, 18)} GEN`);

  if (process.argv.includes('--preflight')) {
    console.log('Preflight passed. No transaction was sent.');
    return;
  }

  const tx = await client.deployContract({
    code: source,
    args: [],
    leaderOnly: false,
    fees: {
      distribution: fees.distribution,
      feeValue: fees.feeValue,
      messageAllocations: fees.messageAllocations
    }
  });
  const transaction = await waitForSuccessfulTransaction(tx, 'NarrowingLedger deployment', false);
  if (!transaction.recipient) throw new Error('Deployment executed but returned no contract address.');

  const out = {
    project: 'Narrowing Authorization Ledger',
    network: chain.name,
    networkKey,
    chainId: chain.id,
    explorerUrl,
    fixtureBase: fixtureBase(),
    fixtureCommit: git('rev-parse HEAD'),
    NarrowingLedger: {
      address: transaction.recipient,
      deployTx: tx,
      status: String(transaction.statusName || transaction.status || 'FINALIZED').toUpperCase(),
      exec: transaction.txExecutionResultName,
      consensus: transaction.result_name || ''
    }
  };

  fs.mkdirSync(path.join(root, 'deploy'), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
  console.log('\nDeployed. Next: node scripts/run_demo.js');
})().catch(error => {
  console.error('FAILED', error?.message || error);
  process.exit(1);
});
