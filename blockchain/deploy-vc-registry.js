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
    // 1. Setup provider and wallet from environment configuration (OWASP A02: no hardcoded keys)
    const provider = new ethers.JsonRpcProvider(process.env.RPC_URL || 'http://127.0.0.1:8545');

    const privateKey = process.env.DEPLOYER_PK || process.env.ISSUER_PK || ethers.Wallet.createRandom().privateKey;
    const wallet = new ethers.Wallet(privateKey, provider);
    console.log(`Deployer address: ${wallet.address}`);

    // 2. Compile contract
    const contractPath = path.resolve(__dirname, 'contracts', 'VCRegistry.sol');
    const source = fs.readFileSync(contractPath, 'utf8');

    const input = {
        language: 'Solidity',
        sources: {
            'VCRegistry.sol': {
                content: source,
            },
        },
        settings: {
            evmVersion: 'paris',
            outputSelection: {
                '*': {
                    '*': ['*'],
                },
            },
        },
    };

    const output = JSON.parse(solc.compile(JSON.stringify(input)));
    if (output.errors && output.errors.some(e => e.severity === 'error')) {
        throw new Error(`Solidity compilation error: ${JSON.stringify(output.errors)}`);
    }

    const contract = output.contracts['VCRegistry.sol']['VCRegistry'];
    const abi = contract.abi;
    const bytecode = contract.evm.bytecode.object;

    // 3. Deploy contract
    const factory = new ethers.ContractFactory(abi, bytecode, wallet);
    console.log('Deploying VCRegistry contract...');
    const vcRegistry = await factory.deploy();
    const txHash = vcRegistry.deploymentTransaction() ? vcRegistry.deploymentTransaction().hash : 'unknown';
    console.log(`Transaction broadcasted to Geth! Tx Hash: ${txHash}`);
    console.log('Waiting for block confirmation... (Please ensure Geth mining is active: miner.start(1))');
    if (vcRegistry.waitForDeployment) {
        await vcRegistry.waitForDeployment();
    } else {
        await vcRegistry.deployed();
    }

    const deployedAddress = vcRegistry.target || vcRegistry.address;
    console.log(`VCRegistry contract deployed to: ${deployedAddress}`);

    // 4. Save contract address and ABI
    const artifacts = {
        address: deployedAddress,
        abi: abi,
    };

    fs.writeFileSync(
        path.resolve(__dirname, 'VCRegistry.json'),
        JSON.stringify(artifacts, null, 2)
    );

    console.log('Contract artifacts saved to VCRegistry.json');
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
