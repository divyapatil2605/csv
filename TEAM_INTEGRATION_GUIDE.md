# SSI-3VM Team Integration & Deployment Guide

This guide is designed for teammates performing final VM integration, blockchain deployment, and functional end-to-end testing of the secured `ssi-3vm` Self-Sovereign Identity platform.

---

## Architecture Overview

```
                      +-----------------------------+
                      |   Private Geth Blockchain   |
                      |   Chain ID: 4321            |
                      |   Contracts:                |
                      |     - EthereumDIDRegistry   |
                      |     - VCRegistry            |
                      +--------------+--------------+
                                     ^
                                     | JSON-RPC :8545
             +-----------------------+-----------------------+
             |                                               |
+------------+------------+                     +------------+------------+
|        Issuer VM        |                     |       Verifier VM       |
|  - issuer-service :3000 |                     |  - verifier-agent :8081 |
|  - issuer-dashboard:5173|                     |  - verifier-wallet:5175 |
+------------+------------+                     +------------+------------+
             |                                               |
             | DIDComm v2                                    | DIDComm v2
             v                                               v
      +-------------------------------------------------------------+
      |                  DIDComm Mediator Gateway                   |
      |                  Port: 4000 (HTTP / WS)                     |
      |                  Challenge-Response Auth                    |
      +------------------------------+------------------------------+
                                     ^
                                     | DIDComm v2
                        +------------+------------+
                        |        Holder VM        |
                        |  - holder-agent :3001   |
                        |  - holder-wallet :5174  |
                        |  - WebCrypto AES Vault  |
                        +-------------------------+
```

---

## 1. Environment Setup

### Step 1: Copy Environment Templates
```bash
# Root
cp .env.example .env

# Configure your host static IP or VM IP for RPC_URL
# Example: RPC_URL=http://192.168.245.65:8545
```

### Step 2: Initialize Database Files from Samples
```bash
cp issuer-vm/issuer-service/data/database.sample.json issuer-vm/issuer-service/data/database.json
cp verifier-vm/verifier-agent/data/verifier_db.sample.json verifier-vm/verifier-agent/data/verifier_db.json
```

### Step 3: Populate Secure Keys in `.env`
Set the following variables in `.env`:
- `ISSUER_PK`: The private key of your authorized university issuer.
- `ADMIN_JWT_SECRET`: A random 32+ character hex secret (`node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`).
- `ADMIN_PASSWORD`: Administrative fallback password (default: `Admin@Secure2026!`).
- `TRUSTED_ISSUERS`: Comma-separated list of authorized issuer DIDs (e.g. `did:ethr:4321:0xB00721C14067984af0d3B340Ac0CD1034cD78f8f`).

---

## 2. Deploying Smart Contracts

To compile and deploy the updated `VCRegistry.sol` to your private Geth node:

```bash
cd blockchain
# Deploy VCRegistry
node deploy-vc-registry.js
```

Note the output contract address and update `VC_REGISTRY_ADDRESS` and `VC_REGISTRY_ADDR` in your `.env` file across the VMs.

### Authorizing an Issuer on the Contract:
The deploying address is automatically authorized upon contract creation. To authorize additional issuers:
```javascript
const vcRegistry = new ethers.Contract(VC_REGISTRY_ADDRESS, abi, deployerWallet);
await vcRegistry.addIssuer("0xYourNewIssuerAddress");
```

---

## 3. Starting the Services

### Option A: Using Docker Compose
```bash
export POSTGRES_PASSWORD="YourStrongPostgresPassword2026!"
export REDIS_PASSWORD="YourStrongRedisPassword2026!"
docker-compose up -d --build
```

### Option B: Local Microservices (Manual / Development)

1. **Start DIDComm Mediator:**
   ```bash
   cd didcomm-mediator
   node app.js
   # Running on http://localhost:4000
   ```

2. **Start Issuer Service:**
   ```bash
   cd issuer-vm/issuer-service
   node app.js
   # Running on http://localhost:3000
   ```

3. **Start Verifier Agent:**
   ```bash
   cd verifier-vm/verifier-agent
   node index.js
   # Running on http://localhost:8081
   ```

4. **Start Frontends (Vite Dev Servers):**
   ```bash
   # Issuer Dashboard (Port 5173)
   cd issuer-vm/issuer-dashboard && npm run dev

   # Holder Wallet (Port 5174)
   cd holder-vm/holder-wallet && npm run dev

   # Verifier Wallet (Port 5175)
   cd verifier-vm/verifier-wallet && npm run dev
   ```

---

## 4. Running Validation & Regression Tests

Run the standalone independent OWASP security test suite:
```bash
node test_owasp_security_suite.mjs
```

Run Part 1 core cryptographic tests:
```bash
node run_part1_tests.mjs
```
*(Tests FT-01, FT-02, FT-04, and FT-06 run completely offline. FT-03 and FT-05 will pass once mediator on :4000 and issuer on :3000 are running).*

Run Part 2 performance benchmarks:
```bash
node run_part2_tests.mjs
```

---

## 5. Security Protocols Implemented & Expected Behaviors

1. **Issuer Dashboard Authentication:**
   - Navigating to the dashboard requires authentication.
   - For local admin, sign in using `admin@mit.edu` and password `Admin@Secure2026!` (or value configured in `ADMIN_PASSWORD`).
   - The received session JWT is passed in `Authorization: Bearer <token>` on all administrative requests.

2. **Holder Wallet WebCrypto Vault:**
   - On first login or profile selection, set a passphrase to encrypt your private key.
   - Your private key is encrypted with AES-GCM and stored in `localStorage` under `ssi-vault-<userId>`.
   - Clicking "Lock Vault" clears the private key from memory. Re-enter your passphrase to unlock.

3. **DIDComm Challenge-Response:**
   - The wallet automatically requests a challenge from the mediator upon connecting.
   - The mediator generates a single-use nonce.
   - The wallet signs the nonce with its private key and sends an authenticated subscription.
   - Once authenticated, pending credentials delivered via DIDComm will appear in the wallet.

4. **Fail-Closed Verification:**
   - Any tampered presentation or credential will be rejected by the verifier with a clear verification failure message.
   - Unregistered or revoked credentials on the blockchain registry will be flagged as `INVALID_OR_REVOKED`.
