import { createRequire } from 'module';
import path from 'path';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function loadModule(name) {
    const dirs = [
        path.resolve(__dirname, '../issuer-vm/issuer-service/node_modules'),
        path.resolve(__dirname, '../verifier-vm/verifier-agent/node_modules'),
        path.resolve(__dirname, '../didcomm-mediator/node_modules')
    ];
    for (const d of dirs) {
        try {
            return require(path.join(d, name));
        } catch (e) {}
    }
    return require(name);
}

const { ethers } = loadModule('ethers');
const fs = loadModule('fs-extra');
const solc = loadModule('solc');
const dotenv = loadModule('dotenv');

dotenv.config({ path: path.resolve(__dirname, '../.env') });

async function main() {
    const rpcUrl = process.env.RPC_URL || 'http://192.168.233.65:8545';
    const provider = new ethers.JsonRpcProvider(rpcUrl);

    const privateKey = process.env.DEPLOYER_PK || process.env.ISSUER_PK;
    if (!privateKey) throw new Error("No private key configured");
    const wallet = new ethers.Wallet(privateKey, provider);
    console.log(`\n======================================================`);
    console.log(`Connecting to Geth RPC: ${rpcUrl}`);
    console.log(`Deployer Address: ${wallet.address}`);
    const balance = await provider.getBalance(wallet.address);
    console.log(`Deployer Balance: ${ethers.formatEther(balance)} ETH`);
    console.log(`======================================================\n`);

    if (balance === 0n) {
        throw new Error("Deployer balance is 0. Please ensure Geth miner is running!");
    }

    // 1. Deploy EthereumDIDRegistry
    console.log('--- Step 1: Deploying EthereumDIDRegistry (ERC-1056) ---');
    const didArtifact = require(path.resolve(__dirname, '../verifier-vm/verifier-agent/node_modules/ethr-did-resolver/lib/config/EthereumDIDRegistry.js')).EthereumDIDRegistry;
    const didFactory = new ethers.ContractFactory(didArtifact.abi, didArtifact.bytecode, wallet);
    const didRegistry = await didFactory.deploy();
    console.log(`EthereumDIDRegistry tx hash: ${didRegistry.deploymentTransaction().hash}`);
    await didRegistry.waitForDeployment();
    const didRegistryAddress = await didRegistry.getAddress();
    console.log(`✅ EthereumDIDRegistry deployed at: ${didRegistryAddress}\n`);

    // 2. Compile & Deploy VCRegistry.sol
    console.log('--- Step 2: Compiling & Deploying VCRegistry.sol ---');
    const contractPath = path.resolve(__dirname, 'contracts', 'VCRegistry.sol');
    const source = fs.readFileSync(contractPath, 'utf8');
    const input = {
        language: 'Solidity',
        sources: {
            'VCRegistry.sol': { content: source }
        },
        settings: {
            evmVersion: 'paris',
            outputSelection: { '*': { '*': ['*'] } }
        }
    };
    const output = JSON.parse(solc.compile(JSON.stringify(input)));
    if (output.errors && output.errors.some(e => e.severity === 'error')) {
        throw new Error(`Solidity compilation error: ${JSON.stringify(output.errors)}`);
    }
    const contract = output.contracts['VCRegistry.sol']['VCRegistry'];
    const vcFactory = new ethers.ContractFactory(contract.abi, contract.evm.bytecode.object, wallet);
    const vcRegistry = await vcFactory.deploy();
    console.log(`VCRegistry tx hash: ${vcRegistry.deploymentTransaction().hash}`);
    await vcRegistry.waitForDeployment();
    const vcRegistryAddress = await vcRegistry.getAddress();
    console.log(`✅ VCRegistry deployed at: ${vcRegistryAddress}\n`);

    // 3. Ensure issuer is authorized
    console.log('--- Step 3: Authorizing Issuer on VCRegistry ---');
    const isAuth = await vcRegistry.isAuthorizedIssuer(wallet.address);
    if (!isAuth) {
        const tx = await vcRegistry.authorizeIssuer(wallet.address);
        await tx.wait();
        console.log(`✅ Authorized issuer: ${wallet.address}`);
    } else {
        console.log(`✅ Deployer is already authorized issuer: ${wallet.address}`);
    }

    // 4. Update configuration files
    console.log('\n--- Step 4: Updating Environment Configuration ---');
    
    // Save to blockchain/VCRegistry.json
    fs.writeFileSync(
        path.resolve(__dirname, 'VCRegistry.json'),
        JSON.stringify({ address: vcRegistryAddress, abi: contract.abi }, null, 2)
    );

    // Save to issuer-service lib/VCRegistry.json
    const issuerVcJsonPath = path.resolve(__dirname, '../issuer-vm/issuer-service/lib/VCRegistry.json');
    if (fs.existsSync(issuerVcJsonPath)) {
        const existing = JSON.parse(fs.readFileSync(issuerVcJsonPath, 'utf8'));
        existing.address = vcRegistryAddress;
        fs.writeFileSync(issuerVcJsonPath, JSON.stringify(existing, null, 2));
    }

    // Update .env file
    const envPath = path.resolve(__dirname, '../.env');
    let envContent = fs.readFileSync(envPath, 'utf8');
    envContent = envContent.replace(/VC_REGISTRY_ADDR=.*/g, `VC_REGISTRY_ADDR=${vcRegistryAddress}`);
    envContent = envContent.replace(/VC_REGISTRY_ADDRESS=.*/g, `VC_REGISTRY_ADDRESS=${vcRegistryAddress}`);
    envContent = envContent.replace(/ETHR_DID_REGISTRY_ADDRESS=.*/g, `ETHR_DID_REGISTRY_ADDRESS=${didRegistryAddress}`);
    envContent = envContent.replace(/DEPLOYED_ADDR=.*/g, `DEPLOYED_ADDR=${didRegistryAddress}`);
    fs.writeFileSync(envPath, envContent);
    console.log('✅ Updated .env with new contract addresses');

    console.log(`\n======================================================`);
    console.log(`🎉 DEPLOYMENT COMPLETE!`);
    console.log(`EthereumDIDRegistry : ${didRegistryAddress}`);
    console.log(`VCRegistry          : ${vcRegistryAddress}`);
    console.log(`======================================================\n`);
}

main().catch(err => {
    console.error("Deployment failed:", err);
    process.exit(1);
});
