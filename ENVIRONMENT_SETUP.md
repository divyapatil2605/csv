# SSI-3VM Environment Setup & Key Rotation Guide

This document details all environment variables, secure secret configuration, key rotation procedures, and credential hygiene practices for the `ssi-3vm` project.

---

## 1. Environment Variable Reference

| Variable | Scope | Required / Optional | Description | Sample / Default Value |
|---|---|---|---|---|
| `RPC_URL` | Global | Required | JSON-RPC endpoint of private Geth node | `http://192.168.245.65:8545` |
| `CHAIN_ID` | Global | Required | Private Ethereum network chain ID | `4321` |
| `ETHR_DID_REGISTRY_ADDRESS` | Global | Required | Deployed EthereumDIDRegistry contract address | `0x0130110D59e0b9475642D5c12dd616B3c4ede79A` |
| `VC_REGISTRY_ADDRESS` / `VC_REGISTRY_ADDR` | Global | Required | Deployed VCRegistry contract address | `0x7f347d1AFb2E5D47eD85FB67E8181d6DaBB37645` |
| `MEDIATOR_URL` | Global | Required | Base URL of DIDComm Mediator Gateway | `http://127.0.0.1:4000` |
| `ISSUER_URL` | Global | Optional | Base URL of Issuer Service API | `http://127.0.0.1:3000` |
| `VERIFIER_URL` | Global | Optional | Base URL of Verifier Agent API | `http://127.0.0.1:8081` |
| `ISSUER_PK` | Issuer VM | **Required** | Secp256k1 private key of university issuer | `0x...` (Keep Secret!) |
| `ADMIN_JWT_SECRET` | Issuer VM | **Required** | Secret key for signing admin session JWTs (min 32 chars) | `0x...` (Keep Secret!) |
| `ADMIN_EMAIL` | Issuer VM | Optional | Local admin email address | `admin@mit.edu` |
| `ADMIN_PASSWORD` | Issuer VM | Optional | Local admin login password | `Admin@Secure2026!` |
| `TRUSTED_ISSUERS` | Verifier VM | **Required** | Comma-separated list of authorized issuer DIDs | `did:ethr:4321:0xB00721C14067984af0d3B340Ac0CD1034cD78f8f` |
| `AZURE_CLIENT_ID` | Issuer VM | Optional | Application / Client ID in Microsoft Entra ID | `your-azure-app-client-id` |
| `AZURE_TENANT_ID` | Issuer VM | Optional | Directory / Tenant ID in Microsoft Entra ID | `your-azure-tenant-id` |
| `ALLOWED_ORIGINS` | All APIs | Optional | Comma-separated CORS allowed origins | `http://localhost:5173,http://localhost:5174,http://localhost:5175` |
| `POSTGRES_PASSWORD` | Docker | **Required** | Database password for postgres container | Must be set before `docker-compose up` |
| `REDIS_PASSWORD` | Docker | **Required** | Redis authentication password | Must be set before `docker-compose up` |

---

## 2. Key Rotation Procedure

Because previous development versions committed private keys to the repository, all previously exposed keys must be treated as compromised. Follow this procedure before production deployment:

### 1. Generate New Issuer Private Key:
```bash
node -e "console.log('0x' + require('crypto').randomBytes(32).toString('hex'))"
```
Derive the new issuer address:
```bash
node -e "const { Wallet } = require('ethers'); console.log(new Wallet('0xYOUR_NEW_KEY').address);"
```

### 2. Authorize New Issuer on VCRegistry Smart Contract:
Using the contract owner's wallet:
```javascript
const contract = new ethers.Contract(VC_REGISTRY_ADDRESS, abi, ownerWallet);
const tx = await contract.addIssuer("0xNEW_ISSUER_ADDRESS");
await tx.wait();
console.log("Authorized new issuer on-chain.");
```

### 3. Revoke Old Issuer (if rotating):
```javascript
const tx = await contract.removeIssuer("0xOLD_COMPROMISED_ISSUER_ADDRESS");
await tx.wait();
console.log("Revoked old issuer on-chain.");
```

### 4. Update Verifier Whitelist:
In `verifier-vm/verifier-agent/.env`:
```
TRUSTED_ISSUERS=did:ethr:4321:0xNEW_ISSUER_ADDRESS
```

### 5. Generate New Admin JWT Secret:
```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```
Place in `issuer-vm/issuer-service/.env` as:
```
ADMIN_JWT_SECRET=your_new_random_64_character_hex_secret
```

---

## 3. Database Initialization from Sanitized Templates

To avoid accidental exposure of student PII, production deployments initialize databases from clean template files:

```bash
# 1. Initialize Issuer Service Database
cp issuer-vm/issuer-service/data/database.sample.json issuer-vm/issuer-service/data/database.json

# 2. Initialize Verifier Agent Database
cp verifier-vm/verifier-agent/data/verifier_db.sample.json verifier-vm/verifier-agent/data/verifier_db.json
```

These `.json` databases are ignored by `.gitignore` and will never be committed to Git.
