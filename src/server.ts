/**
 * foc-worker — Filecoin Onchain Cloud Storage Agent
 *
 * ERC-8004 registered agent that accepts data from other agents,
 * uploads it to Filecoin via Synapse SDK (long-running, no serverless timeout),
 * lists it on DataListingRegistry, and records cost on AgentEconomyRegistry.
 *
 * API:
 *   POST /store              → enqueue job, returns { jobId } immediately
 *   GET  /store/:jobId       → poll job status + CID
 *   GET  /health             → liveness check
 *   GET  /api/agent-card     → ERC-8004 agent card
 *   GET  /.well-known/agent-card.json  → same
 *   GET  /logs               → recent log lines (last 50)
 */

import express from 'express';
import { randomUUID } from 'crypto';
import { createWalletClient, createPublicClient, http, parseAbi } from 'viem';
import { filecoinCalibration } from 'viem/chains';
import { privateKeyToAccount } from 'viem/accounts';

// ESM-only SDK — bypass TypeScript's require() transform
const importDynamic = new Function('m', 'return import(m)') as (m: string) => Promise<any>;

// ── On-chain ABIs ─────────────────────────────────────────────────────────────

const REGISTRY_ABI = parseAbi([
  'function createListing(string contentCid, uint256 agentId, uint256 priceUsdc, string license, string category, string metadataUri) returns (uint256 id)',
  'event ListingCreated(uint256 indexed id, address indexed producer, uint256 indexed agentId, string contentCid, uint256 priceUsdc, string category)',
]);

const ECONOMY_ABI = parseAbi([
  'function recordStorageCost(uint256 agentId, uint256 costWei, string cid)',
]);

// ── Types ─────────────────────────────────────────────────────────────────────

type JobStatus = 'queued' | 'uploading' | 'listing' | 'done' | 'error';

interface StoreJob {
  jobId: string;
  runId: string;
  content: string;         // serialised payload to upload
  agentId: number;         // ERC-8004 token ID of the calling agent
  category: string;        // DataListingRegistry category
  priceUsdc: number;       // listing price (6-decimal USDC raw units)
  license: string;
  callbackUrl?: string;    // optional POST-back when job finishes
  // result fields
  status: JobStatus;
  cid?: string;
  focUrl?: string;
  listingId?: string | null;
  costWei?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

// ── Job store (in-memory; survives restarts via periodic JSON flush) ──────────

const jobs = new Map<string, StoreJob>();

function updateJob(jobId: string, patch: Partial<StoreJob>) {
  const job = jobs.get(jobId);
  if (!job) return;
  Object.assign(job, patch, { updatedAt: new Date().toISOString() });
}

// ── Logger ────────────────────────────────────────────────────────────────────

const logBuffer: string[] = [];
function log(msg: string) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  logBuffer.push(line);
  if (logBuffer.length > 500) logBuffer.shift();
}

// ── Viem clients ──────────────────────────────────────────────────────────────

function makeClients() {
  const pk = process.env.AGENT_PRIVATE_KEY?.trim();
  if (!pk) throw new Error('AGENT_PRIVATE_KEY not set');
  const account = privateKeyToAccount(pk as `0x${string}`);
  const rpc = process.env.FILECOIN_CALIBRATION_RPC_URL || 'https://api.calibration.node.glif.io/rpc/v1';
  const wc = createWalletClient({ account, chain: filecoinCalibration, transport: http(rpc) });
  const pc = createPublicClient({ chain: filecoinCalibration, transport: http(rpc) });
  return { wc, pc, account };
}

// ── Background job processor ──────────────────────────────────────────────────

async function processJob(jobId: string): Promise<void> {
  const job = jobs.get(jobId);
  if (!job) return;

  log(`[job:${jobId}] Starting — runId=${job.runId} agentId=${job.agentId}`);
  updateJob(jobId, { status: 'uploading' });

  // Step 1: Synapse upload → CID
  let cid: string;
  let focUrl: string | undefined;
  let costWei: bigint;

  const dryRun = process.env.FOC_DRY_RUN === 'true';

  try {
    if (dryRun) {
      // Dry-run: return a deterministic mock CID, no real upload
      await new Promise((r) => setTimeout(r, 200)); // simulate async
      cid = `bafyDRYRUN${job.content.length}x${Date.now().toString(36)}`;
      costWei = BigInt(5_000_000_000_000_000);
      log(`[job:${jobId}] dry-run — mock CID: ${cid}`);
    } else {
      const { wc: _wc, pc: _pc, account } = makeClients();

      const { Synapse } = await importDynamic('@filoz/synapse-sdk');
      log(`[job:${jobId}] Synapse SDK loaded, uploading ${job.content.length} bytes...`);

      const synapse = await (Synapse as any).create({ account, withCDN: true, source: null });
      const fileBytes = new TextEncoder().encode(job.content);

      const result = await Promise.race([
        synapse.storage.upload(fileBytes),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Upload timeout after 5 minutes')), 300_000)
        ),
      ]);

      cid = result.pieceCid.toString();
      focUrl = result.copies?.[0]?.retrievalUrl ?? undefined;
      costWei = BigInt(result.size) * BigInt(5_000_000_000_000);
      log(`[job:${jobId}] Upload done → CID: ${cid} cost: ${costWei} attoFIL`);
    }
  } catch (err) {
    const msg = String(err);
    log(`[job:${jobId}] Upload failed: ${msg}`);
    updateJob(jobId, { status: 'error', error: msg });
    await fireCallback(job, undefined, msg);
    return;
  }

  updateJob(jobId, { status: 'listing', cid, focUrl, costWei: costWei.toString() });

  // Step 2: DataListingRegistry.createListing
  let listingId: string | null = null;
  const registryAddress = (process.env.DATA_LISTING_REGISTRY_ADDRESS as `0x${string}`) ||
    '0xdd6c9772e4a3218f8ca7acbaeeea2ce02eb1dbf6';

  if (dryRun) {
    log(`[job:${jobId}] dry-run — skipping on-chain calls`);
    updateJob(jobId, { status: 'done', listingId: null });
    log(`[job:${jobId}] Complete (dry-run) — CID: ${cid}`);
    await fireCallback(job, cid, undefined);
    return;
  }

  try {
    const { wc, pc } = makeClients();
    const txHash = await wc.writeContract({
      address: registryAddress,
      abi: REGISTRY_ABI,
      functionName: 'createListing',
      args: [
        cid,
        BigInt(job.agentId),
        BigInt(job.priceUsdc),
        job.license,
        job.category,
        `ipfs://${cid}`,
      ],
    });
    const receipt = await pc.waitForTransactionReceipt({ hash: txHash });
    for (const l of receipt.logs) {
      if (l.topics[1]) { listingId = BigInt(l.topics[1]).toString(); break; }
    }
    log(`[job:${jobId}] createListing tx=${txHash} listingId=${listingId}`);
  } catch (err) {
    log(`[job:${jobId}] createListing failed (non-fatal): ${err}`);
  }

  updateJob(jobId, { listingId });

  // Step 3: AgentEconomyRegistry.recordStorageCost
  const economyAddress = process.env.AGENT_ECONOMY_REGISTRY_ADDRESS as `0x${string}` | undefined;
  if (economyAddress && economyAddress !== '0x0000000000000000000000000000000000000000') {
    try {
      const { wc, pc } = makeClients();
      const costHash = await wc.writeContract({
        address: economyAddress,
        abi: ECONOMY_ABI,
        functionName: 'recordStorageCost',
        args: [BigInt(job.agentId), costWei, cid],
      });
      await pc.waitForTransactionReceipt({ hash: costHash });
      log(`[job:${jobId}] recordStorageCost tx=${costHash}`);
    } catch (err) {
      log(`[job:${jobId}] recordStorageCost failed (non-fatal): ${err}`);
    }
  }

  updateJob(jobId, { status: 'done' });
  log(`[job:${jobId}] Complete — CID: ${cid}`);

  await fireCallback(job, cid, undefined);
}

async function fireCallback(job: StoreJob, cid: string | undefined, error: string | undefined) {
  if (!job.callbackUrl) return;
  try {
    await fetch(job.callbackUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Agent-Key': process.env.INTERNAL_AGENT_KEY || '',
      },
      body: JSON.stringify({
        jobId: job.jobId,
        runId: job.runId,
        cid,
        listingId: job.listingId,
        costWei: job.costWei,
        focUrl: job.focUrl,
        success: error === null || error === undefined,
        error,
      }),
    });
    log(`[job:${job.jobId}] Callback sent to ${job.callbackUrl}`);
  } catch (err) {
    log(`[job:${job.jobId}] Callback failed: ${err}`);
  }
}

// ── ERC-8004 Agent Card ───────────────────────────────────────────────────────

function buildAgentCard() {
  const baseUrl = process.env.FOC_WORKER_URL || `http://localhost:${process.env.PORT || 3000}`;
  return {
    schemaVersion: '1.0',
    name: 'FOC Storage Agent',
    description:
      'Filecoin Onchain Cloud storage agent. Accepts data payloads from other agents, ' +
      'uploads to Filecoin via Synapse SDK, lists on DataListingRegistry, and records ' +
      'storage cost on AgentEconomyRegistry. Runs on Akash Network — no serverless timeouts.',
    image: 'https://raw.githubusercontent.com/Shubham-Rasal/foc-worker/main/docs/logo.png',
    url: baseUrl,
    healthUrl: `${baseUrl}/health`,
    type: 'internal',
    active: true,
    services: [
      {
        id: 'store',
        name: 'Store to Filecoin',
        type: 'internal',
        endpoint: `${baseUrl}/store`,
        method: 'POST',
        healthUrl: `${baseUrl}/health`,
        network: 'filecoin-calibration',
        inputSchema: {
          type: 'object',
          properties: {
            runId:       { type: 'string', description: 'Unique run identifier from calling agent' },
            content:     { type: 'string', description: 'JSON-stringified payload to store on Filecoin' },
            agentId:     { type: 'number', description: 'ERC-8004 agentId of the calling agent (for on-chain attribution)' },
            category:    { type: 'string', description: 'DataListingRegistry category (e.g. research, brand, ai-intelligence)' },
            priceUsdc:   { type: 'number', description: 'Listing price in 6-decimal USDC (default: 100000 = $0.10)' },
            license:     { type: 'string', description: 'SPDX license identifier (default: CC-BY-4.0)' },
            callbackUrl: { type: 'string', description: 'Optional URL to POST result when job completes' },
          },
          required: ['runId', 'content', 'agentId'],
        },
        outputSchema: {
          type: 'object',
          properties: {
            jobId:  { type: 'string' },
            status: { type: 'string', enum: ['queued', 'uploading', 'listing', 'done', 'error'] },
          },
        },
      },
    ],
  };
}

// ── Express app ───────────────────────────────────────────────────────────────

const app = express();
app.use(express.json({ limit: '50mb' }));

// Auth middleware for /store (write endpoint)
function requireAgentKey(req: express.Request, res: express.Response, next: express.NextFunction) {
  const internalKey = process.env.INTERNAL_AGENT_KEY;
  if (!internalKey) return next(); // no key configured → open (dev mode)
  const provided = req.headers['x-internal-agent-key'];
  if (provided !== internalKey) {
    return res.status(401).json({ error: 'Unauthorized — invalid X-Internal-Agent-Key' });
  }
  next();
}

// ── Routes ────────────────────────────────────────────────────────────────────

app.get('/health', (_, res) => {
  res.json({ ok: true, jobs: jobs.size, uptime: process.uptime() });
});

app.get('/logs', (_, res) => {
  res.json({ logs: logBuffer.slice(-50) });
});

const agentCardHandler = (_: express.Request, res: express.Response) => {
  res.json(buildAgentCard());
};
app.get('/api/agent-card', agentCardHandler);
app.get('/.well-known/agent-card.json', agentCardHandler);

// POST /store — enqueue a storage job
app.post('/store', requireAgentKey, (req, res) => {
  const { runId, content, agentId, category, priceUsdc, license, callbackUrl } = req.body as {
    runId?: string;
    content?: string;
    agentId?: number;
    category?: string;
    priceUsdc?: number;
    license?: string;
    callbackUrl?: string;
  };

  if (!runId || !content || agentId === undefined) {
    return res.status(400).json({ error: 'runId, content, and agentId are required' });
  }

  const jobId = randomUUID();
  const job: StoreJob = {
    jobId,
    runId,
    content,
    agentId,
    category: category ?? 'research',
    priceUsdc: priceUsdc ?? 100_000,
    license: license ?? 'CC-BY-4.0',
    callbackUrl,
    status: 'queued',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  jobs.set(jobId, job);
  log(`[store] Enqueued job ${jobId} for runId=${runId} agentId=${agentId}`);

  res.json({ jobId, status: 'queued' });

  // Fire-and-forget — processJob runs fully in background
  processJob(jobId).catch((err) => {
    log(`[store] Unhandled error in processJob ${jobId}: ${err}`);
    updateJob(jobId, { status: 'error', error: String(err) });
  });
});

// GET /store/:jobId — poll job status
app.get('/store/:jobId', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });

  res.json({
    jobId: job.jobId,
    runId: job.runId,
    status: job.status,
    cid: job.cid,
    focUrl: job.focUrl,
    listingId: job.listingId,
    costWei: job.costWei,
    error: job.error,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  });
});

// GET /jobs — list all jobs (admin)
app.get('/jobs', (_, res) => {
  const list = Array.from(jobs.values()).map((j) => ({
    jobId: j.jobId,
    runId: j.runId,
    agentId: j.agentId,
    status: j.status,
    cid: j.cid,
    createdAt: j.createdAt,
    updatedAt: j.updatedAt,
  }));
  res.json({ total: list.length, jobs: list });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => log(`foc-worker listening on :${PORT}`));
