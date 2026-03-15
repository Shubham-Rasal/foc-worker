/**
 * Register foc-worker on the ERC-8004 IdentityRegistry (filecoinCalibration).
 *
 * Usage:
 *   FOC_WORKER_URL=https://<akash-url> AGENT_PRIVATE_KEY=0x... node register-agent.mjs
 *
 * After running, set FOC_WORKER_AGENT_ID in the Akash env + in each calling agent's env.
 */

import { createWalletClient, createPublicClient, http, parseAbi } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { filecoinCalibration } from 'viem/chains';

const IDENTITY_REGISTRY = '0xa450345b850088f68b8982c57fe987124533e194';
const RPC = process.env.FILECOIN_CALIBRATION_RPC_URL || 'https://api.calibration.node.glif.io/rpc/v1';

const focWorkerUrl = process.env.FOC_WORKER_URL;
if (!focWorkerUrl) {
  console.error('Error: FOC_WORKER_URL env var is required (e.g. https://<akash-url>)');
  process.exit(1);
}

const AGENT_CARD_URL = `${focWorkerUrl}/api/agent-card`;

const ABI = parseAbi([
  'function register(string agentURI) returns (uint256 agentId)',
  'event AgentRegistered(uint256 indexed agentId, address indexed owner, string agentURI)',
]);

const pk = process.env.AGENT_PRIVATE_KEY;
if (!pk) {
  console.error('Error: AGENT_PRIVATE_KEY env var is required');
  process.exit(1);
}

const account = privateKeyToAccount(pk);
console.log('Registering from wallet:', account.address);
console.log('Agent card URL:', AGENT_CARD_URL);

const walletClient = createWalletClient({
  account,
  chain: filecoinCalibration,
  transport: http(RPC),
});

const publicClient = createPublicClient({
  chain: filecoinCalibration,
  transport: http(RPC),
});

try {
  console.log('\nSending register() transaction...');
  const hash = await walletClient.writeContract({
    address: IDENTITY_REGISTRY,
    abi: ABI,
    functionName: 'register',
    args: [AGENT_CARD_URL],
    gas: BigInt(8_000_000_000),
  });
  console.log('Tx hash:', hash);

  console.log('Waiting for receipt...');
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  console.log('Status:', receipt.status);

  const registryLog = receipt.logs.find(
    (l) => l.address.toLowerCase() === IDENTITY_REGISTRY.toLowerCase()
  );

  if (registryLog) {
    const agentId = BigInt(registryLog.topics[1]).toString();
    console.log('\n✅ foc-worker registered successfully!');
    console.log('agentId:', agentId);
    console.log('\nSet these env vars on the Akash deployment and all calling agents:');
    console.log(`  FOC_WORKER_AGENT_ID=${agentId}`);
    console.log('\nUpdate akash.sdl.yaml:');
    console.log(`  - FOC_WORKER_AGENT_ID=${agentId}`);
  } else {
    console.log('Receipt:', JSON.stringify(receipt, null, 2));
  }
} catch (err) {
  console.error('Error:', err.message || err);
  process.exit(1);
}
