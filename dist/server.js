"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = __importDefault(require("express"));
const accounts_1 = require("viem/accounts");
const app = (0, express_1.default)();
app.use(express_1.default.json({ limit: '50mb' }));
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
            if (!pk)
                throw new Error('AGENT_PRIVATE_KEY not set');
            const account = (0, accounts_1.privateKeyToAccount)(pk);
            const { Synapse } = await Promise.resolve().then(() => __importStar(require('@filoz/synapse-sdk')));
            const synapse = Synapse.create({ account, withCDN, source: null });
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
        }
        catch (e) {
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
                }
                catch (cbErr) {
                    console.error(`[foc-worker] Callback failed for ${runId}:`, cbErr);
                }
            }
        }
    })();
});
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`foc-worker listening on :${PORT}`));
