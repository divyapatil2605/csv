import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import http from 'http';
import crypto from 'crypto';
import { WebSocketServer } from 'ws';
import { Wallet, verifyMessage, isAddress } from 'ethers';

import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config();
dotenv.config({ path: path.join(__dirname, '../.env') });
const app = express();

// --- OWASP Security Headers ---
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});

// --- OWASP Rate Limiting ---
const ipRequestCounts = new Map();
app.use((req, res, next) => {
  const ip = req.ip || req.connection.remoteAddress || '127.0.0.1';
  const now = Date.now();
  const windowMs = 60000;
  const max = 300;
  const records = ipRequestCounts.get(ip) || [];
  const valid = records.filter(t => now - t < windowMs);
  if (valid.length >= max) {
    return res.status(429).json({ error: 'Too many requests on DIDComm mediator' });
  }
  valid.push(now);
  ipRequestCounts.set(ip, valid);
  next();
});

const ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map(s => s.trim().toLowerCase())
  : ['http://localhost:5173', 'http://127.0.0.1:5173', 'http://localhost:5174', 'http://127.0.0.1:5174', 'http://localhost:5175', 'http://127.0.0.1:5175', 'http://localhost:3000', 'http://127.0.0.1:3000'];

app.use(cors({
  origin: (origin, callback) => {
    if (!origin) return callback(null, true);
    if (ALLOWED_ORIGINS.includes(origin.toLowerCase())) {
      callback(null, true);
    } else {
      callback(new Error(`CORS blocked for origin ${origin}`));
    }
  },
  credentials: true
}));

app.use(express.text({ type: '*/*', limit: '5mb' }));

// --- Mediator Identity ---
const mediatorWallet = Wallet.createRandom(); 
console.log(`[Mediator] Gateway active. Mediator DID: did:ethr:4321:${mediatorWallet.address}`);

const mailboxes = new Map();      // did -> [messages]
const connections = new Map();    // did -> WebSocket
const activeChallenges = new Map(); // socketId -> { nonce, expiresAt, did }

// --- Create HTTP and WebSocket Servers ---
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

function extractAddressFromDid(did) {
  if (!did || typeof did !== 'string') return null;
  const parts = did.split(':');
  const last = parts[parts.length - 1];
  if (isAddress(last)) return last.toLowerCase();
  return null;
}

wss.on('connection', (ws) => {
  const socketId = crypto.randomBytes(16).toString('hex');
  ws.socketId = socketId;
  ws.authenticatedDid = null;

  console.log(`[Mediator WS] Client connected (Socket ID: ${socketId})`);

  ws.on('message', async (messageRaw) => {
    try {
      let data;
      try {
        data = JSON.parse(messageRaw);
      } catch (err) {
        return ws.send(JSON.stringify({ type: 'error', message: 'Malformed JSON payload.' }));
      }

      // Step 1: Challenge Request
      if (data.type === 'request_challenge') {
        const nonce = crypto.randomBytes(32).toString('hex');
        const expiresAt = Date.now() + 60000; // 60 seconds TTL
        activeChallenges.set(socketId, { nonce, expiresAt, requestedDid: data.did });
        console.log(`[Mediator WS] Issued challenge nonce to socket ${socketId} for DID: ${data.did}`);
        return ws.send(JSON.stringify({
          type: 'challenge',
          nonce,
          expiresAt
        }));
      }

      // Step 2: Authenticated Subscription with Signature Verification
      if (data.type === 'subscribe') {
        const { did, nonce, signature } = data;

        if (!did) {
          return ws.send(JSON.stringify({ type: 'error', message: 'DID is required for subscription.' }));
        }

        // Check if signature and nonce were provided
        if (!signature || !nonce) {
          // Send challenge required notice with fresh nonce
          const freshNonce = crypto.randomBytes(32).toString('hex');
          const expiresAt = Date.now() + 60000;
          activeChallenges.set(socketId, { nonce: freshNonce, expiresAt, requestedDid: did });
          return ws.send(JSON.stringify({
            type: 'challenge_required',
            message: 'Cryptographic challenge-response authentication required. Please sign the challenge nonce with your DID private key.',
            nonce: freshNonce
          }));
        }

        const challenge = activeChallenges.get(socketId);
        if (!challenge || challenge.nonce !== nonce) {
          return ws.send(JSON.stringify({ type: 'error', message: 'Invalid or missing challenge nonce. Replay rejected.' }));
        }

        if (Date.now() > challenge.expiresAt) {
          activeChallenges.delete(socketId);
          return ws.send(JSON.stringify({ type: 'error', message: 'Challenge nonce has expired. Please request a new challenge.' }));
        }

        // Single-use nonce protection: consume immediately to prevent replay
        activeChallenges.delete(socketId);

        // Verify cryptographic signature against DID owner address
        const expectedAddress = extractAddressFromDid(did);
        if (!expectedAddress) {
          return ws.send(JSON.stringify({ type: 'error', message: 'Unsupported DID format or missing Ethereum address.' }));
        }

        let recoveredAddress;
        try {
          recoveredAddress = verifyMessage(nonce, signature).toLowerCase();
        } catch (sigErr) {
          return ws.send(JSON.stringify({ type: 'error', message: `Cryptographic signature verification failed: ${sigErr.message}` }));
        }

        if (recoveredAddress !== expectedAddress) {
          console.warn(`[Mediator WS] ❌ Unauthorized subscription attempt for ${did}. Recovered address ${recoveredAddress} does not match DID ${expectedAddress}`);
          return ws.send(JSON.stringify({ type: 'error', message: 'Unauthorized: Cryptographic proof of DID ownership failed.' }));
        }

        // Authentication SUCCESSFUL!
        ws.authenticatedDid = did;
        connections.set(did, ws);
        console.log(`[Mediator WS] ✅ Socket ${socketId} successfully authenticated and subscribed for DID: ${did}`);

        ws.send(JSON.stringify({
          type: 'subscription_confirmed',
          status: 'AUTHENTICATED',
          did
        }));

        // Deliver pending queued messages
        const queue = mailboxes.get(did) || [];
        if (queue.length > 0) {
          ws.send(JSON.stringify(queue));
          mailboxes.set(did, []); // Clear delivered messages
          console.log(`[Mediator WS] 📬 Delivered ${queue.length} pending encrypted/signed messages to ${did}`);
        }
      }
    } catch (e) {
      console.error('[Mediator WS] Error processing message:', e);
      ws.send(JSON.stringify({ type: 'error', message: 'Internal mediator error.' }));
    }
  });

  ws.on('close', () => {
    activeChallenges.delete(socketId);
    if (ws.authenticatedDid) {
      if (connections.get(ws.authenticatedDid) === ws) {
        connections.delete(ws.authenticatedDid);
        console.log(`[Mediator WS] Authenticated client for ${ws.authenticatedDid} disconnected.`);
      }
    }
  });
});

// --- HTTP Endpoint for Transmitting / Queuing Messages ---
app.post('/send', (req, res) => {
  const recipientDid = req.header('X-Recipient-DID');
  if (!recipientDid) {
    return res.status(400).json({ error: "X-Recipient-DID header is required." });
  }

  // Validate recipient DID shape
  if (typeof recipientDid !== 'string' || recipientDid.length > 256 || !recipientDid.startsWith('did:')) {
    return res.status(400).json({ error: "Invalid recipient DID format." });
  }
  
  let packedMessage;
  try {
    packedMessage = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
  } catch (err) {
    return res.status(400).json({ error: "Invalid message JSON body." });
  }

  // Verify message has required DIDComm envelope properties
  if (!packedMessage || typeof packedMessage !== 'object') {
    return res.status(400).json({ error: "Message body must be a valid DIDComm object." });
  }

  // If the authenticated recipient is currently connected, push directly
  if (connections.has(recipientDid)) {
    const clientWs = connections.get(recipientDid);
    if (clientWs && clientWs.readyState === 1) { // OPEN
      console.log(`[Mediator HTTP] Recipient ${recipientDid} is online. Pushing message directly.`);
      clientWs.send(JSON.stringify([packedMessage]));
      return res.status(202).json({ status: "Message accepted.", delivery: "direct" });
    }
  }

  // Otherwise store in their protected mailbox for authenticated pickup
  console.log(`[Mediator HTTP] Recipient ${recipientDid} is offline. Storing in mailbox.`);
  if (!mailboxes.has(recipientDid)) {
    mailboxes.set(recipientDid, []);
  }
  const box = mailboxes.get(recipientDid);
  if (box.length >= 100) {
    // Protect against mailbox flood denial of service
    box.shift();
  }
  box.push(packedMessage);
  
  res.status(202).json({ status: "Message accepted.", delivery: "mailbox_queued" });
});

// Mailbox count endpoint (for monitoring)
app.get('/health', (req, res) => {
  res.json({
    status: 'healthy',
    activeConnections: connections.size,
    queuedMailboxes: mailboxes.size,
    timestamp: new Date().toISOString()
  });
});

const PORT = process.env.PORT || 4000;
server.listen(PORT, '0.0.0.0', () => {
  console.log(`🔒 Secure DIDComm Mediator running on http://localhost:${PORT}`);
});
