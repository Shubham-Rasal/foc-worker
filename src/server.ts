import express from 'express';
import { privateKeyToAccount } from 'viem/accounts';

const app = express();
app.use(express.json({ limit: '50mb' }));

app.get('/health', (_, res) => res.json({ ok: true }));

app.post('/store', async (req, res) => {
  const { content, runId, callbackUrl, withCDN = true } = req.body;
  if (!content || !runId) {
    return res.status(400).json({ error: 'content and runId required' });
  }

  res.json({ status: 'queued', runId });

  (async () => {
    try {
      const pk = process.env.AGENT_PRIVATE_KEY?.trim();
      if (!pk) throw new Error('AGENT_PRIVATE_KEY not set');
      const account = privateKeyToAccount(pk as `0x${string}`);
      const { Synapse } = await import('@filoz/synapse-sdk');
      const synapse = Synapse.create({ account, withCDN, source: null } as any);
      const fileBytes = new TextEncoder().encode(content);
      const result = await synapse.storage.upload(fileBytes);
      const cid = result.pieceCid.toString();
      console.log(`[foc-worker] Uploaded ${runId} → ${cid}`);
      if (callbackUrl) {
        await fetch(callbackUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Internal-Agent-Key': process.env.INTERNAL_AGENT_KEY || '',
          },
          body: JSON.stringify({ runId, cid, success: true }),
        });
        console.log(`[foc-worker] Callback sent for ${runId}`);
      }
    } catch (e) {
      console.error(`[foc-worker] Upload failed for ${runId}:`, e);
      if (callbackUrl) {
        try {
          await fetch(callbackUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Internal-Agent-Key': process.env.INTERNAL_AGENT_KEY || '',
            },
            body: JSON.stringify({ runId, success: false, error: String(e) }),
          });
        } catch (cbErr) {
          console.error(`[foc-worker] Callback failed for ${runId}:`, cbErr);
        }
      }
    }
  })();
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`foc-worker listening on :${PORT}`));
