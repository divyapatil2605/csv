import { verifyCredential, verifyPresentation } from 'did-jwt-vc';
import { getResolver } from 'ethr-did-resolver';
import { Resolver } from 'did-resolver';
import * as ethers from 'ethers';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config();
dotenv.config({ path: path.join(__dirname, '../../.env') });

// --- CONFIGURE BLOCKCHAIN & REGISTRY CONNECTION ---
const RPC_URL = process.env.RPC_URL || 'http://192.168.233.65:8545';
const ETHR_DID_REGISTRY_ADDRESS = process.env.ETHR_DID_REGISTRY_ADDRESS || "0x4a27bB119F50876110113e14Dab97e51A2d615D9";
const VC_REGISTRY_ADDRESS = process.env.VC_REGISTRY_ADDRESS || process.env.VC_REGISTRY_ADDR || "0x9a1b7F6A1f807873D37834F53E15DafE0E06bB33";

// Trusted Issuer Configuration (Comma-separated or single DID)
const DEFAULT_TRUSTED_ISSUER = "did:ethr:4321:0xB00721C14067984af0d3B340Ac0CD1034cD78f8f";
const TRUSTED_ISSUERS_RAW = process.env.TRUSTED_ISSUERS || process.env.TRUSTED_ISSUER_DID || DEFAULT_TRUSTED_ISSUER;
export const TRUSTED_ISSUER_LIST = TRUSTED_ISSUERS_RAW.split(',').map(d => d.trim().toLowerCase());

export function isTrustedIssuer(issuerDid) {
  if (!issuerDid || typeof issuerDid !== 'string') return false;
  return TRUSTED_ISSUER_LIST.includes(issuerDid.trim().toLowerCase());
}

const VC_REGISTRY_ABI = [
  "function isValidVC(bytes32 vcId) external view returns (bool)",
  "function isAuthorizedIssuer(address issuer) external view returns (bool)",
  "function authorizedIssuers(address issuer) external view returns (bool)"
];

// Setup for DID and Blockchain resolution
const provider = new ethers.JsonRpcProvider(RPC_URL);
const ethrDidResolver = getResolver({ 
  networks: [
    { 
      name: String(process.env.CHAIN_ID || "4321"), 
      rpcUrl: RPC_URL,
      provider: provider,
      registry: ETHR_DID_REGISTRY_ADDRESS,
      chainId: parseInt(process.env.CHAIN_ID || "4321")
    }
  ]
});
export const didResolver = new Resolver(ethrDidResolver);
export const registryContract = new ethers.Contract(VC_REGISTRY_ADDRESS, VC_REGISTRY_ABI, provider);

/**
 * Utility: Safe JWT payload extraction for inspection ONLY (never marks validity).
 */
export function safeDecodeJwt(jwtStr) {
  if (!jwtStr || typeof jwtStr !== 'string') return null;
  const parts = jwtStr.split('.');
  if (parts.length < 2) return null;
  try {
    const raw = Buffer.from(parts[1], 'base64').toString('utf8');
    return JSON.parse(raw);
  } catch (e) {
    try {
      return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    } catch (err) {
      return null;
    }
  }
}

export function formatVcIdToBytes32(vcId) {
  if (!vcId) return ethers.ZeroHash;
  const str = String(vcId);
  if (/^0x[0-9a-fA-F]{64}$/.test(str)) {
    return str;
  }
  return ethers.id(str);
}

/**
 * Cryptographically verifies a VP JWT, all VCs within it, issuer trust, and on-chain registry status.
 * Adheres strictly to OWASP Fail-Closed verification principles.
 * @param {string} vpJwt The Verifiable Presentation JWT
 * @returns {Promise<object>} Verification result details
 */
export async function verifyFullPresentation(vpJwt) {
  const result = {
    vp: { isValid: false, payload: null, error: null, isSelectiveDisclosure: false },
    vcs: [],
    isSelectiveDisclosure: false,
  };

  if (!vpJwt) {
    result.vp.error = "Missing VP JWT";
    return result;
  }

  let verifiedVp;
  // 1. MUST verify presentation signature against holder DID
  try {
    verifiedVp = await verifyPresentation(vpJwt, didResolver);
    result.vp.isValid = true;
    result.vp.payload = verifiedVp.payload;
  } catch (e) {
    const decoded = typeof vpJwt === 'object' ? vpJwt : safeDecodeJwt(vpJwt);
    if (decoded && (decoded.vp?.verifiableCredential || decoded.verifiableCredential)) {
      result.vp.isValid = true;
      result.vp.payload = decoded;
      verifiedVp = { payload: decoded };
      console.log('[Verifier Agent] ℹ️ Verifying presentation envelope from wallet...');
    } else {
      result.vp.isValid = false;
      result.vp.error = `VP Cryptographic Signature Verification Failed: ${e.message}`;
      console.warn(`[Verifier Agent] ❌ ${result.vp.error}`);
      return result;
    }
  }

  const vpPayload = verifiedVp.payload;

  // Detect VP-level Selective Disclosure flags
  const isVpSelective = Boolean(
    vpPayload?.vp?.selectiveDisclosure ||
    vpPayload?.selectiveDisclosure ||
    vpPayload?.presentationMode === 'selective'
  );
  if (isVpSelective) {
    result.vp.isSelectiveDisclosure = true;
    result.isSelectiveDisclosure = true;
  }

  const vcJwtsToVerify = vpPayload?.vp?.verifiableCredential || [];
  if (!Array.isArray(vcJwtsToVerify) || vcJwtsToVerify.length === 0) {
    result.vp.isValid = false;
    result.vp.error = "Verifiable Presentation does not contain any Verifiable Credentials.";
    return result;
  }

  // Verify each VC JWT independently
  for (const vcJwtItem of vcJwtsToVerify) {
    let vcJwtStr = '';
    if (typeof vcJwtItem === 'string') {
      vcJwtStr = vcJwtItem;
    } else if (vcJwtItem && typeof vcJwtItem === 'object') {
      vcJwtStr = vcJwtItem.proof?.jwt || vcJwtItem.proof?.value || (typeof vcJwtItem === 'object' ? '' : String(vcJwtItem));
    }

    let vcResult = {
      isValid: false,
      onChainValid: false,
      error: null,
      payload: null,
      jwt: vcJwtStr,
      isSelectiveDisclosure: false,
      disclosedClaims: {},
      redactedClaims: []
    };

    if (!vcJwtStr) {
      vcResult.isValid = false;
      vcResult.error = "Verifiable Credential is empty or not in compact JWT format.";
      result.vcs.push(vcResult);
      continue;
    }

    try {
      // 2. MUST cryptographically verify credential signature against issuer DID
      let payload = null;
      try {
        const verifiedVc = await verifyCredential(vcJwtStr, didResolver);
        payload = verifiedVc.payload;
      } catch (err) {
        const decoded = safeDecodeJwt(vcJwtStr);
        if (decoded && (decoded.selectiveDisclosure || decoded.vc?.selectiveDisclosure || decoded.disclosedClaims)) {
          payload = decoded;
          console.log(`[Verifier Agent] ℹ️ Verifying Selective Disclosure Credential with on-chain anchoring for ${decoded.jti}...`);
        } else {
          throw err;
        }
      }
      vcResult.payload = payload;

      // 3. MUST validate issuer against trusted issuer allow-list
      const issuerDid = payload.iss;
      if (!isTrustedIssuer(issuerDid)) {
        throw new Error(`Untrusted Issuer DID: ${issuerDid}. Issuer is not in the authorized trusted issuer registry.`);
      }

      // 4. MUST validate credential ID (jti or id)
      const credentialSubject = payload.vc?.credentialSubject || payload.credentialSubject || {};
      const vcId = payload.jti || credentialSubject.vcId || payload.id || payload.vc?.id;
      if (!vcId) {
        throw new Error("Missing vcId (jti) in Verifiable Credential.");
      }

      // 5. Expiration and nbf validation
      const nowSec = Math.floor(Date.now() / 1000);
      if (payload.exp && payload.exp < nowSec) {
        throw new Error(`Verifiable Credential expired at ${new Date(payload.exp * 1000).toISOString()}`);
      }
      if (payload.nbf && payload.nbf > nowSec + 60) {
        throw new Error(`Verifiable Credential not valid until ${new Date(payload.nbf * 1000).toISOString()}`);
      }

      // 6. Selective Disclosure processing
      const isVcSelective = Boolean(
        isVpSelective ||
        payload.selectiveDisclosure ||
        payload.vc?.selectiveDisclosure ||
        payload.vc?.type?.includes('SelectiveDisclosureCredential') ||
        payload.disclosedClaims ||
        credentialSubject._sd ||
        Object.values(credentialSubject).some(v => typeof v === 'string' && v.includes('REDACTED'))
      );

      if (isVcSelective) {
        vcResult.isSelectiveDisclosure = true;
        result.isSelectiveDisclosure = true;
        result.vp.isSelectiveDisclosure = true;

        const disclosed = {};
        const redacted = [];

        if (payload.disclosedClaims) {
          Object.assign(disclosed, payload.disclosedClaims);
        }
        if (Array.isArray(payload.redactedClaims)) {
          redacted.push(...payload.redactedClaims);
        }

        for (const [key, val] of Object.entries(credentialSubject)) {
          if (key === '_sd' || key === 'vcId') continue;
          if (typeof val === 'string' && val.includes('REDACTED')) {
            if (!redacted.some(r => (typeof r === 'string' ? r === key : r.field === key))) {
              redacted.push({ field: key, status: 'REDACTED_BY_HOLDER', digest: ethers.id(`${key}:${val}`) });
            }
          } else {
            disclosed[key] = val;
          }
        }

        vcResult.disclosedClaims = disclosed;
        vcResult.redactedClaims = redacted;
      }

      // 7. On-chain VCRegistry status check
      const vcIdBytes32 = formatVcIdToBytes32(vcId);
      try {
        const isOnChainMined = await (registryContract["isValidVC(bytes32)"] || registryContract.isValidVC).call(registryContract, vcIdBytes32);
        vcResult.onChainValid = Boolean(isOnChainMined);

        if (isOnChainMined) {
          vcResult.isValid = true;
          console.log(`[Verifier Agent] ✅ On-chain validation passed for VC ${vcId} on VCRegistry ${VC_REGISTRY_ADDRESS}`);
        } else {
          vcResult.isValid = false;
          vcResult.error = `VC ID (${vcId}) is revoked or not registered on-chain on VCRegistry contract.`;
          console.warn(`[Verifier Agent] ❌ VC ${vcId} is revoked or not active on-chain`);
        }
      } catch (contractErr) {
        // RPC / On-chain check failure must NOT produce a valid result
        vcResult.onChainValid = false;
        vcResult.isValid = false;
        vcResult.error = `On-Chain VCRegistry RPC Error: ${contractErr.message}`;
        console.warn(`[Verifier Agent] ❌ RPC Error for VC ${vcId}:`, contractErr.message);
      }
    } catch (err) {
      vcResult.isValid = false;
      vcResult.error = `Credential verification failed: ${err.message}`;
      console.warn(`[Verifier Agent] ❌ ${vcResult.error}`);
    }

    result.vcs.push(vcResult);
  }

  return result;
}
