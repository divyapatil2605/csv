import { ethers } from 'ethers';
import fs from 'fs-extra';
import path from 'path';
import solc from 'solc';
import dotenv from 'dotenv';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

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
    await vcRegistry.waitForDeployment ? await vcRegistry.waitForDeployment() : await vcRegistry.deployed();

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
