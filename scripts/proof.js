const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { execSync } = require('child_process');
const { createClient, chains } = require('genlayer-js');

const root = path.join(__dirname, '..');
const config = JSON.parse(fs.readFileSync(path.join(root, 'deploy', 'contracts.json'), 'utf8'));
const chain = chains[config.networkKey || 'studionet'];
const client = createClient({ chain });

const sha256 = buffer => crypto.createHash('sha256').update(buffer).digest('hex');

function dependsHash(source) {
  const match = source.match(/py-genlayer:([0-9a-z]+)/);
  return match ? match[1] : null;
}

function git(args) {
  try {
    return execSync(`git ${args}`, { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return null;
  }
}

function packageVersion(name) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, 'node_modules', name, 'package.json'), 'utf8')).version;
  } catch {
    return null;
  }
}

(async () => {
  const address = config.NarrowingLedger.address;
  const localPath = path.join(root, 'contracts', 'narrowing_ledger.py');
  const local = fs.readFileSync(localPath);
  const onchain = Buffer.from(await client.getContractCode(address), 'utf8');

  const contract = {
    name: 'NarrowingLedger',
    address,
    sourceFile: 'contracts/narrowing_ledger.py',
    deployedByteSize: onchain.length,
    localByteSize: local.length,
    deployedSha256: sha256(onchain),
    localSha256: sha256(local),
    byteParity: onchain.equals(local),
    genvmRunner: dependsHash(local.toString('utf8')),
    sourceLastCommit: git('log -1 --format=%H -- contracts/narrowing_ledger.py'),
    deployTx: config.NarrowingLedger.deployTx,
    deployStatus: config.NarrowingLedger.status,
    deployConsensus: config.NarrowingLedger.consensus
  };

  const summaryPath = path.join(root, 'deploy', 'run_summary.json');
  const summary = fs.existsSync(summaryPath) ? JSON.parse(fs.readFileSync(summaryPath, 'utf8')) : null;

  const proof = {
    project: 'Narrowing Authorization Ledger',
    network: config.network,
    networkKey: config.networkKey,
    chainId: config.chainId,
    explorerUrl: config.explorerUrl,
    contractUrl: `${config.explorerUrl}/address/${address}`,
    generatedAt: new Date().toISOString(),
    deploymentCommit: git('log -1 --format=%H -- contracts'),
    proofCommit: git('rev-parse HEAD'),
    fixtureBase: config.fixtureBase,
    fixtureCommit: config.fixtureCommit || null,
    contracts: [contract],
    runtime: {
      runner: 'py-genlayer',
      hash: contract.genvmRunner,
      version: 'GenVM Python SDK v0.2.1 series (runner hash content-addressed)'
    },
    sdks: {
      genlayerJs: packageVersion('genlayer-js'),
      genlayerPy: 'not a dependency of this repo; the contract runtime is the py-genlayer runner pinned above'
    },
    demo: summary
  };

  fs.writeFileSync(path.join(root, 'deploy', 'proof.json'), JSON.stringify(proof, null, 2));
  console.log(JSON.stringify(proof, null, 2));
  if (!contract.byteParity) {
    console.error('BYTE PARITY FAILED');
    process.exit(2);
  }
})().catch(error => {
  console.error('FAILED', error?.message || error);
  process.exit(1);
});
