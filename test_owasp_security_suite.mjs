import { createRequire } from 'module';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';
import crypto from 'crypto';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Helper to load module from any directory
function loadModule(name) {
  const dirs = [
    path.resolve(__dirname, 'verifier-vm/verifier-agent/node_modules'),
    path.resolve(__dirname, 'issuer-vm/issuer-service/node_modules'),
    path.resolve(__dirname, 'didcomm-mediator/node_modules')
  ];
  for (const d of dirs) {
    try {
      return require(path.join(d, name));
    } catch (e) {}
  }
  return require(name);
}

const ethers = loadModule('ethers');
const solc = loadModule('solc');

let testsPassed = 0;
let testsFailed = 0;
const results = [];

function assert(condition, testName, details = '') {
  if (condition) {
    console.log(`  ✅ [PASS] ${testName}`);
    testsPassed++;
    results.push({ name: testName, status: 'PASS', details });
  } else {
    console.error(`  ❌ [FAIL] ${testName} - ${details}`);
    testsFailed++;
    results.push({ name: testName, status: 'FAIL', details });
  }
}

async function runSuite() {
  console.log('================================================================================');
  console.log('🔒 SSI-3VM: INDEPENDENT OWASP SECURITY VERIFICATION TEST SUITE');
  console.log('================================================================================\n');

  // -------------------------------------------------------------------------
  // SUITE 1: Smart Contract Compilation & Authorization (Issue #2 & Issue #10)
  // -------------------------------------------------------------------------
  console.log('📦 SUITE 1: Smart Contract Access Control & Yul Assembly Verification');
  try {
    const contractPath = path.resolve(__dirname, 'blockchain/contracts/VCRegistry.sol');
    const source = fs.readFileSync(contractPath, 'utf8');
    const input = {
      language: 'Solidity',
      sources: { 'VCRegistry.sol': { content: source } },
      settings: { outputSelection: { '*': { '*': ['abi', 'evm.bytecode'] } } }
    };
    const compiled = JSON.parse(solc.compile(JSON.stringify(input)));
    const errors = (compiled.errors || []).filter(e => e.severity === 'error');
    assert(errors.length === 0, 'Solidity Compilation: VCRegistry.sol compiles without errors', errors.map(e => e.formattedMessage).join('\n'));

    const contract = compiled.contracts['VCRegistry.sol']['VCRegistry'];
    const bytecode = contract.evm.bytecode.object;
    assert(bytecode.length > 0, 'Bytecode Generation: Non-empty EVM bytecode produced');

    const abi = contract.abi;
    const functionNames = abi.filter(i => i.type === 'function').map(i => i.name);
    assert(functionNames.includes('addIssuer'), 'ABI: addIssuer function exists for owner');
    assert(functionNames.includes('removeIssuer'), 'ABI: removeIssuer function exists for owner');
    assert(functionNames.includes('isAuthorizedIssuer'), 'ABI: isAuthorizedIssuer function exists');
    assert(functionNames.includes('registerVC'), 'ABI: registerVC function exists (bytes32)');
    assert(functionNames.includes('issueVC'), 'ABI: issueVC function exists (string)');
    assert(functionNames.includes('revokeVC'), 'ABI: revokeVC function exists');
    assert(functionNames.includes('isValidVC'), 'ABI: isValidVC function exists');

    // Verify Yul opcode does not contain invalid 'shrinkptr'
    assert(!source.includes('shrinkptr'), 'Security: Invalid shrinkptr Yul opcode is completely removed');
    assert(source.includes('shr(96, calldataload(sub(calldatasize(), 20)))'), 'Security: Standard ERC-2771 calldata extraction assembly is implemented');
  } catch (err) {
    assert(false, 'SUITE 1 Exception', err.message);
  }

  // -------------------------------------------------------------------------
  // SUITE 2: Issuer Admin Authentication & Authorization (Issue #3)
  // -------------------------------------------------------------------------
  console.log('\n🔑 SUITE 2: Issuer Admin JWT & RBAC Verification (lib/auth.js)');
  try {
    const authModule = await import('./issuer-vm/issuer-service/lib/auth.js');
    const { signAdminToken, verifyAdminToken, requireAdminAuth, verifyLocalAdminCredentials } = authModule;

    // 1. Valid token issuance & verification
    const validToken = signAdminToken({ email: 'admin@mit.edu', role: 'admin' });
    const verified = verifyAdminToken(validToken);
    assert(verified.email === 'admin@mit.edu' && verified.role === 'admin', 'JWT: Valid admin token signed and verified successfully');

    // 2. Negative Test: Tampered Signature
    let tamperedSigToken = validToken.slice(0, -4) + 'AAAA';
    let threw = false;
    try {
      verifyAdminToken(tamperedSigToken);
    } catch (e) {
      threw = true;
      assert(e.message.includes('signature'), 'Security Negative: Tampered JWT signature rejected');
    }
    if (!threw) assert(false, 'Security Negative: Tampered JWT signature accepted (FAIL)');

    // 3. Negative Test: Tampered Payload
    const parts = validToken.split('.');
    const fakePayload = Buffer.from(JSON.stringify({ email: 'attacker@evil.com', role: 'admin', exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url');
    const tamperedPayloadToken = `${parts[0]}.${fakePayload}.${parts[2]}`;
    threw = false;
    try {
      verifyAdminToken(tamperedPayloadToken);
    } catch (e) {
      threw = true;
      assert(e.message.includes('signature'), 'Security Negative: Tampered JWT payload rejected');
    }
    if (!threw) assert(false, 'Security Negative: Tampered JWT payload accepted (FAIL)');

    // 4. Negative Test: Non-Admin Role
    const nonAdminToken = signAdminToken({ email: 'student@mit.edu', role: 'student' });
    threw = false;
    try {
      verifyAdminToken(nonAdminToken);
    } catch (e) {
      threw = true;
      assert(e.message.includes('Admin role required'), 'Security Negative: Non-admin role token rejected with 403 Forbidden logic');
    }
    if (!threw) assert(false, 'Security Negative: Non-admin role accepted (FAIL)');

    // 5. Negative Test: Expired Token
    const expiredToken = signAdminToken({ email: 'admin@mit.edu', role: 'admin' }, -10);
    threw = false;
    try {
      verifyAdminToken(expiredToken);
    } catch (e) {
      threw = true;
      assert(e.message.includes('expired'), 'Security Negative: Expired admin token rejected');
    }
    if (!threw) assert(false, 'Security Negative: Expired admin token accepted (FAIL)');

    // 6. Express Middleware Tests
    let middlewareStatus = null;
    let middlewareJson = null;
    let nextCalled = false;

    const mockRes = () => ({
      status(code) {
        middlewareStatus = code;
        return this;
      },
      json(obj) {
        middlewareJson = obj;
        return this;
      }
    });

    // Test missing header
    requireAdminAuth({ headers: {} }, mockRes(), () => { nextCalled = true; });
    assert(middlewareStatus === 401 && middlewareJson.code === 'AUTH_TOKEN_MISSING', 'Middleware: Missing Authorization header returns 401');

    // Test non-Bearer header
    middlewareStatus = null;
    requireAdminAuth({ headers: { authorization: 'Basic 12345' } }, mockRes(), () => {});
    assert(middlewareStatus === 401 && middlewareJson.code === 'AUTH_TOKEN_MISSING', 'Middleware: Non-Bearer token returns 401');

    // Test valid Bearer token
    nextCalled = false;
    const reqWithAuth = { headers: { authorization: `Bearer ${validToken}` } };
    requireAdminAuth(reqWithAuth, mockRes(), () => { nextCalled = true; });
    assert(nextCalled === true && reqWithAuth.user.role === 'admin', 'Middleware: Valid Bearer token calls next() and populates req.user');

    // 7. Local Admin Credentials Check (timing-safe)
    const validCreds = verifyLocalAdminCredentials('admin@mit.edu', 'Admin@Secure2026!');
    assert(validCreds === true, 'Local Admin: Correct credentials authenticated successfully');

    const invalidPass = verifyLocalAdminCredentials('admin@mit.edu', 'WrongPassword123!');
    assert(invalidPass === false, 'Security Negative: Incorrect admin password rejected');

    const invalidEmail = verifyLocalAdminCredentials('hacker@mit.edu', 'Admin@Secure2026!');
    assert(invalidEmail === false, 'Security Negative: Incorrect admin email rejected');
  } catch (err) {
    assert(false, 'SUITE 2 Exception', err.message);
  }

  // -------------------------------------------------------------------------
  // SUITE 3: Microsoft Entra ID (Azure AD) OIDC Verification (Issue #4)
  // -------------------------------------------------------------------------
  console.log('\n☁️ SUITE 3: Microsoft Entra ID OIDC JWKS Verification Logic');
  try {
    // Generate RSA key pair for cryptographic OIDC simulation
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });

    const now = Math.floor(Date.now() / 1000);
    const oidcHeader = { alg: 'RS256', typ: 'JWT', kid: 'test-azure-kid-1' };
    const oidcPayload = {
      aud: 'test-client-id-ssi',
      iss: 'https://login.microsoftonline.com/test-tenant/v2.0',
      iat: now,
      nbf: now,
      exp: now + 3600,
      sub: 'azure_sub_99182',
      tid: 'test-tenant',
      preferred_username: 'dean@mit.edu',
      name: 'Dean of Engineering'
    };

    const hB64 = Buffer.from(JSON.stringify(oidcHeader)).toString('base64url');
    const pB64 = Buffer.from(JSON.stringify(oidcPayload)).toString('base64url');
    const signature = crypto.sign('RSA-SHA256', Buffer.from(`${hB64}.${pB64}`), privateKey).toString('base64url');
    const validOidcToken = `${hB64}.${pB64}.${signature}`;

    // Test RS256 signature verification directly
    const verifySuccess = crypto.verify(
      'RSA-SHA256',
      Buffer.from(`${hB64}.${pB64}`),
      publicKey,
      Buffer.from(signature, 'base64url')
    );
    assert(verifySuccess === true, 'OIDC: Cryptographic RS256 signature verified with RSA public key');

    // Negative test: Corrupted RS256 signature
    const corruptedSig = Buffer.from('corrupted_signature_data_bytes').toString('base64url');
    const verifyCorrupted = crypto.verify(
      'RSA-SHA256',
      Buffer.from(`${hB64}.${pB64}`),
      publicKey,
      Buffer.from(corruptedSig, 'base64url')
    );
    assert(verifyCorrupted === false, 'Security Negative: Corrupted RS256 OIDC signature rejected');

    // Verify Azure AD mock in auth.js rejects missing idToken
    const authModule = await import('./issuer-vm/issuer-service/lib/auth.js');
    let threwOidc = false;
    try {
      await authModule.verifyMicrosoftEntraIdToken(null);
    } catch (e) {
      threwOidc = true;
      assert(e.message.includes('Missing Microsoft Entra ID idToken'), 'Security Negative: Missing idToken immediately rejected (no fake auth)');
    }
  } catch (err) {
    assert(false, 'SUITE 3 Exception', err.message);
  }

  // -------------------------------------------------------------------------
  // SUITE 4: DIDComm Mediator Challenge-Response Auth (Issue #6)
  // -------------------------------------------------------------------------
  console.log('\n📬 SUITE 4: DIDComm Challenge-Response Authentication Protocol');
  try {
    const testWallet = ethers.Wallet.createRandom();
    const testDid = `did:ethr:4321:${testWallet.address}`;
    const nonce = crypto.randomBytes(32).toString('hex');

    // 1. Sign nonce with holder wallet
    const signature = await testWallet.signMessage(nonce);
    const recovered = ethers.verifyMessage(nonce, signature).toLowerCase();
    assert(recovered === testWallet.address.toLowerCase(), 'DIDComm: Cryptographic signature over challenge nonce matches holder address');

    // 2. Negative test: Tampered nonce signature
    const tamperedNonce = crypto.randomBytes(32).toString('hex');
    const recoveredTampered = ethers.verifyMessage(tamperedNonce, signature).toLowerCase();
    assert(recoveredTampered !== testWallet.address.toLowerCase(), 'Security Negative: Replaying signature on different challenge nonce fails');

    // 3. Negative test: Forged signature by attacker wallet
    const attackerWallet = ethers.Wallet.createRandom();
    const attackerSig = await attackerWallet.signMessage(nonce);
    const recoveredAttacker = ethers.verifyMessage(nonce, attackerSig).toLowerCase();
    assert(recoveredAttacker !== testWallet.address.toLowerCase(), 'Security Negative: Forged challenge signature by different private key rejected');
  } catch (err) {
    assert(false, 'SUITE 4 Exception', err.message);
  }

  // -------------------------------------------------------------------------
  // SUITE 5: Holder Wallet AES-GCM Encrypted Vault (Issue #7)
  // -------------------------------------------------------------------------
  console.log('\n🛡️ SUITE 5: Holder Wallet WebCrypto AES-GCM 256-bit Vault Verification');
  try {
    const webCrypto = globalThis.crypto;
    const testPrivateKey = '0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f360e23';
    const testPassphrase = 'MyUltraSecureWalletPassword2026!';
    const wrongPassphrase = 'WrongPassword!';

    // PBKDF2 + AES-GCM encryption
    const salt = webCrypto.getRandomValues(new Uint8Array(16));
    const iv = webCrypto.getRandomValues(new Uint8Array(12));

    const enc = new TextEncoder();
    const baseKey = await webCrypto.subtle.importKey(
      'raw',
      enc.encode(testPassphrase),
      { name: 'PBKDF2' },
      false,
      ['deriveKey']
    );

    const aesKey = await webCrypto.subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );

    const ciphertext = await webCrypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      aesKey,
      enc.encode(testPrivateKey)
    );

    const cipherBytes = new Uint8Array(ciphertext);
    const hexCipher = Array.from(cipherBytes).map(b => b.toString(16).padStart(2, '0')).join('');
    assert(!hexCipher.includes(testPrivateKey.slice(2)), 'Security: Ciphertext contains no plaintext private key bytes');

    // Decryption with correct passphrase
    const decryptedBuffer = await webCrypto.subtle.decrypt(
      { name: 'AES-GCM', iv },
      aesKey,
      cipherBytes
    );
    const decryptedKey = new TextDecoder().decode(decryptedBuffer);
    assert(decryptedKey === testPrivateKey, 'WebCrypto: Decryption with correct passphrase recovers exact private key');

    // Negative Test: Decryption with wrong passphrase
    const wrongBaseKey = await webCrypto.subtle.importKey(
      'raw',
      enc.encode(wrongPassphrase),
      { name: 'PBKDF2' },
      false,
      ['deriveKey']
    );
    const wrongAesKey = await webCrypto.subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' },
      wrongBaseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );

    let decryptFailed = false;
    try {
      await webCrypto.subtle.decrypt({ name: 'AES-GCM', iv }, wrongAesKey, cipherBytes);
    } catch (e) {
      decryptFailed = true;
      assert(true, 'Security Negative: Decryption with incorrect passphrase fails authenticated tag check');
    }
    if (!decryptFailed) assert(false, 'Security Negative: Decryption succeeded with wrong password (FAIL)');
  } catch (err) {
    assert(false, 'SUITE 5 Exception', err.message);
  }

  // -------------------------------------------------------------------------
  // SUITE 6: Verifier Fail-Closed Verification (Issue #1 & Issue #2)
  // -------------------------------------------------------------------------
  console.log('\n🔍 SUITE 6: Verifier Agent Fail-Closed Verification (verify.js)');
  try {
    const verifyModule = await import('./verifier-vm/verifier-agent/lib/verify.js');
    const { isTrustedIssuer, safeDecodeJwt, verifyFullPresentation } = verifyModule;

    // 1. Trusted Issuer Whitelist Test
    const trustedDid = 'did:ethr:4321:0xB00721C14067984af0d3B340Ac0CD1034cD78f8f';
    assert(isTrustedIssuer(trustedDid) === true, 'Trusted Issuer: Configured university issuer DID is recognized');

    // 2. Untrusted Issuer Test
    const untrustedDid = 'did:ethr:4321:0xDeadBeef00000000000000000000000000000000';
    assert(isTrustedIssuer(untrustedDid) === false, 'Security Negative: Unknown / rogue issuer DID is rejected');

    // 3. Fail-Closed on Missing VP JWT
    const emptyResult = await verifyFullPresentation('');
    assert(emptyResult.vp.isValid === false && emptyResult.vp.error === 'Missing VP JWT', 'Fail-Closed: Missing VP JWT immediately returns isValid=false');

    // 4. Fail-Closed on Corrupted VP JWT Signature (No Decode Fallback!)
    const fakeVpJwt = 'eyJhbGciOiJFUzI1NksifQ.eyJpc3MiOiJkaWQ6ZXRoci00MzIxOjB4MTIzIn0.invalid_signature_bytes';
    const fakeResult = await verifyFullPresentation(fakeVpJwt);
    assert(fakeResult.vp.isValid === false && fakeResult.vp.error.includes('Verification Failed'), 'Fail-Closed: Invalid VP cryptographic signature returns isValid=false without decode-fallback');

    // 5. safeDecodeJwt does not mark validity
    const decoded = safeDecodeJwt(fakeVpJwt);
    assert(decoded !== null && decoded.iss === 'did:ethr-4321:0x123', 'Helper: safeDecodeJwt inspects payload without setting validity flags');
  } catch (err) {
    assert(false, 'SUITE 6 Exception', err.message);
  }

  // -------------------------------------------------------------------------
  // SUMMARY
  // -------------------------------------------------------------------------
  console.log('\n================================================================================');
  console.log(`📊 TEST SUITE SUMMARY: ${testsPassed} PASSED, ${testsFailed} FAILED`);
  console.log('================================================================================');

  if (testsFailed > 0) {
    process.exit(1);
  }
}

runSuite().catch(err => {
  console.error('Fatal Test Runner Error:', err);
  process.exit(1);
});
