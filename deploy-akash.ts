/**
 * deploy-akash.ts — One-time Akash deployment script for foc-worker.
 *
 * Usage:
 *   AKASH_API_KEY=ac.sk.production.xxx npx ts-node deploy-akash.ts
 *
 * After running, set FOC_WORKER_URL on all 3 Vercel agents.
 */

import * as fs from 'fs';
import * as path from 'path';

const API = 'https://console-api.akash.network';
const KEY = process.env.AKASH_API_KEY;
if (!KEY) throw new Error('AKASH_API_KEY env var required');

const SDL = fs.readFileSync(path.join(__dirname, 'akash.sdl.yaml'), 'utf8');

async function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function main() {
  console.log('Step 1: Creating deployment...');
  const createRes = await fetch(`${API}/v1/deployments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': KEY! },
    body: JSON.stringify({ sdl: SDL, deposit: 500 }),
  });
  if (!createRes.ok) {
    const text = await createRes.text();
    throw new Error(`Create deployment failed: ${createRes.status} ${text}`);
  }
  const { dseq } = await createRes.json();
  console.log(`  dseq: ${dseq}`);

  console.log('Step 2: Polling for bids (up to 60s)...');
  let bids: any[] = [];
  for (let i = 0; i < 20; i++) {
    await sleep(3000);
    const bidsRes = await fetch(`${API}/v1/bids?dseq=${dseq}`, {
      headers: { 'x-api-key': KEY! },
    });
    if (bidsRes.ok) {
      bids = await bidsRes.json();
      if (bids.length > 0) {
        console.log(`  Found ${bids.length} bid(s)`);
        break;
      }
    }
    process.stdout.write('.');
  }
  console.log();
  if (bids.length === 0) throw new Error('No bids received within 60s');

  console.log('Step 3: Accepting cheapest bid...');
  const cheapest = bids.sort((a: any, b: any) => a.price - b.price)[0];
  console.log(`  Provider: ${cheapest.provider}, price: ${cheapest.price} uakt`);
  const leaseRes = await fetch(`${API}/v1/leases`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': KEY! },
    body: JSON.stringify({ dseq, provider: cheapest.provider }),
  });
  if (!leaseRes.ok) {
    const text = await leaseRes.text();
    throw new Error(`Create lease failed: ${leaseRes.status} ${text}`);
  }
  await leaseRes.json();

  console.log('Step 4: Waiting for deployment to start (30s)...');
  await sleep(30000);

  console.log('Step 5: Getting public URL...');
  const deployRes = await fetch(`${API}/v1/deployments/${dseq}`, {
    headers: { 'x-api-key': KEY! },
  });
  if (!deployRes.ok) {
    const text = await deployRes.text();
    throw new Error(`Get deployment failed: ${deployRes.status} ${text}`);
  }
  const deployment = await deployRes.json();
  const uris = deployment?.services?.['foc-worker']?.uris;
  if (!uris || uris.length === 0) {
    console.log('Deployment details:', JSON.stringify(deployment, null, 2));
    throw new Error('No URIs found. Check deployment status above.');
  }

  const workerUrl = `https://${uris[0]}`;
  console.log('\n✓ Deployment complete!');
  console.log(`\nFOC_WORKER_URL = ${workerUrl}`);
  console.log('\nNext steps:');
  console.log(`  vercel env add FOC_WORKER_URL production --force  (for each agent)`);
  console.log(`  Set AGENT_PRIVATE_KEY in Akash env and redeploy if needed`);
}

main().catch(e => { console.error(e); process.exit(1); });
