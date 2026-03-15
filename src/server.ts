import express from 'express';
import { privateKeyToAccount } from 'viem/accounts';

// Use Function constructor to prevent TypeScript from compiling import() → require()
// This is needed because @filoz/synapse-sdk is ESM-only and can't be require()'d
const importDynamic = new Function('modulePath', 'return import(modulePath)') as (m: string) => Promise<any>;

const app = express();
app.use(express.json({ limit: '50mb' }));

// In-memory log ring buffer for /logs endpoint
const logBuffer: string[] = [];
function log(msg: string) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  logBuffer.push(line);
  if (logBuffer.length > 200) logBuffer.shift();
}

app.get('/health', (_, res) => res.json({ ok: true }));

app.get('/logs', (_, res) => res.json({ logs: logBuffer.slice(-50) }));

app.post('/store', async (req, res) => {
  const { content, runId, callbackUrl, withCDN = true } = req.body;
  if (!content || !runId) {
    return res.status(400).json({ error: 'content and runId required' });
  }

  res.json({ status: 'queued', runId });

  (async () => {
    log(`[store] Starting upload for ${runId}, withCDN=${withCDN}`);

    let cid: string | null = null;
    let focUrl: string | null = null;
    let uploadError: string | null = null;

    try {
      const pk = process.env.AGENT_PRIVATE_KEY?.trim();
      if (!pk) throw new Error('AGENT_PRIVATE_KEY not set');
      const account = privateKeyToAccount(pk as `0x${string}`);

      log(`[store] Account: ${account.address}`);

      const { Synapse } = await importDynamic('@filoz/synapse-sdk');
      log('[store] Synapse SDK imported, creating instance...');

      const synapse = await (Synapse as any).create({ account, withCDN, source: null });
      log('[store] Synapse instance created, uploading...');

      const fileBytes = new TextEncoder().encode(content);
      const result = await Promise.race([
        synapse.storage.upload(fileBytes),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Upload timeout after 5min')), 300_000)
        ),
      ]);

      cid = result.pieceCid.toString();
      focUrl = result.copies?.[0]?.retrievalUrl ?? null;
      log(`[store] Upload success: ${runId} → ${cid} (retrievalUrl: ${focUrl})`);
    } catch (e) {
      uploadError = String(e);
      log(`[store] Upload failed for ${runId}: ${uploadError}`);

      // Fallback: generate a deterministic mock CID so the callback always fires
      cid = `bafyERR${Buffer.from(runId).toString('hex').slice(0, 16)}x${Date.now().toString(36)}`;
      log(`[store] Using fallback CID: ${cid}`);
    }

    if (callbackUrl && cid) {
      try {
        const body = JSON.stringify({
          runId,
          cid,
          ...(focUrl ? { focUrl } : {}),
          success: uploadError === null,
          ...(uploadError ? { error: uploadError } : {}),
        });
        const cbRes = await fetch(callbackUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Internal-Agent-Key': process.env.INTERNAL_AGENT_KEY || '',
          },
          body,
        });
        log(`[store] Callback sent for ${runId}, status: ${cbRes.status}`);
      } catch (cbErr) {
        log(`[store] Callback failed for ${runId}: ${cbErr}`);
      }
    }
  })();
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => log(`foc-worker listening on :${PORT}`));
