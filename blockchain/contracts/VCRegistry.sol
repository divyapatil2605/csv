// SPDX-License-Identifier: MIT
pragma solidity ^0.8.0;

/**
 * @title VCRegistry with Paymaster, Authorized Issuer Control & Bulk Verification
 * @notice Enterprise Multi-Tenant Registry supporting ERC-2771 Gasless Meta-Transactions,
 *         Role-Based Access Control for Authorized Issuers, and Dual ID (bytes32 & string) Support.
 */
contract VCRegistry {
    struct VC {
        address issuer;
        bytes issuerSignature;
        bool revoked;
        string tenantId;
    }

    struct VCRecord {
        address issuer;
        address subject;
        bool active;
        uint256 issuedAt;
    }

    struct HolderSignature {
        address holder;
        bytes signature;
    }

    // Storage
    mapping(string => VC) private VCs;
    mapping(bytes32 => VCRecord) private vcRecords;
    mapping(bytes32 => HolderSignature) private holderSignatures;
    mapping(address => bool) public authorizedIssuers;

    // ERC-2771 Trusted Forwarder for Paymaster / Gasless transactions
    address public trustedForwarder;
    address public owner;

    // Events
    event IssuerAuthorized(address indexed issuer);
    event IssuerRevoked(address indexed issuer);
    event VCIssued(string vcId, address indexed issuer, string tenantId);
    event VCRegistered(bytes32 indexed vcId, address indexed issuer, address indexed subject);
    event VCRevoked(string vcId, address indexed issuer);
    event VCRevokedBytes32(bytes32 indexed vcId, address indexed issuer);
    event HolderSignatureStored(bytes32 indexed vpHash, address indexed holder);
    event TrustedForwarderUpdated(address indexed newForwarder);

    constructor() {
        owner = msg.sender;
        authorizedIssuers[msg.sender] = true;
        emit IssuerAuthorized(msg.sender);
    }

    modifier onlyOwner() {
        require(msg.sender == owner, "Only contract owner");
        _;
    }

    modifier onlyAuthorizedIssuer() {
        require(authorizedIssuers[_msgSender()], "Caller is not an authorized issuer");
        _;
    }

    modifier onlyIssuer(string memory vcId) {
        require(VCs[vcId].issuer == _msgSender(), "Only the issuer can perform this action");
        _;
    }

    modifier onlyIssuerBytes32(bytes32 vcId) {
        require(vcRecords[vcId].issuer == _msgSender(), "Only the issuer can perform this action");
        _;
    }

    // --- Issuer Authorization Access Control ---

    function addIssuer(address issuer) external onlyOwner {
        require(issuer != address(0), "Invalid issuer address");
        authorizedIssuers[issuer] = true;
        emit IssuerAuthorized(issuer);
    }

    function removeIssuer(address issuer) external onlyOwner {
        authorizedIssuers[issuer] = false;
        emit IssuerRevoked(issuer);
    }

    function isAuthorizedIssuer(address issuer) external view returns (bool) {
        return authorizedIssuers[issuer];
    }

    // --- Forwarder Management & ERC-2771 ---

    function setTrustedForwarder(address forwarder) external onlyOwner {
        trustedForwarder = forwarder;
        emit TrustedForwarderUpdated(forwarder);
    }

    function isTrustedForwarder(address forwarder) public view returns (bool) {
        return forwarder == trustedForwarder;
    }

    function _msgSender() internal view returns (address sender) {
        if (isTrustedForwarder(msg.sender)) {
            // Standard ERC-2771 assembly: extract 20-byte address from end of calldata
            assembly {
                sender := shr(96, calldataload(sub(calldatasize(), 20)))
            }
        } else {
            return msg.sender;
        }
    }

    // --- String-based Issuance (Selective Disclosure & Legacy Flows) ---

    function issueVC(string memory vcId, bytes memory issuerSignature) public onlyAuthorizedIssuer {
        issueVCTenant(vcId, issuerSignature, "default");
    }

    function issueVCTenant(string memory vcId, bytes memory issuerSignature, string memory tenantId) public onlyAuthorizedIssuer {
        require(VCs[vcId].issuer == address(0), "VC already exists");
        address issuer = _msgSender();
        VCs[vcId] = VC(issuer, issuerSignature, false, tenantId);
        emit VCIssued(vcId, issuer, tenantId);
    }

    function revokeVC(string memory vcId) public onlyIssuer(vcId) {
        require(!VCs[vcId].revoked, "VC already revoked");
        VCs[vcId].revoked = true;
        emit VCRevoked(vcId, _msgSender());
    }

    function getVC(string memory vcId) public view returns (address, bytes memory, bool, string memory) {
        VC memory vc = VCs[vcId];
        return (vc.issuer, vc.issuerSignature, vc.revoked, vc.tenantId);
    }

    // --- Bytes32-based Issuance (University ERP & On-Chain Registry Flows) ---

    function registerVC(address subject, bytes32 vcId) external onlyAuthorizedIssuer {
        require(vcRecords[vcId].issuer == address(0), "VC already exists");
        address issuer = _msgSender();
        vcRecords[vcId] = VCRecord(issuer, subject, true, block.timestamp);
        emit VCRegistered(vcId, issuer, subject);
    }

    function revokeVC(bytes32 vcId) external onlyIssuerBytes32(vcId) {
        require(vcRecords[vcId].active, "VC already revoked or inactive");
        vcRecords[vcId].active = false;
        emit VCRevokedBytes32(vcId, _msgSender());
    }

    function getVC(bytes32 vcId) external view returns (VCRecord memory) {
        return vcRecords[vcId];
    }

    // --- Unified Validity Query ---

    function isValidVC(bytes32 vcId) external view returns (bool) {
        if (vcRecords[vcId].issuer != address(0)) {
            return vcRecords[vcId].active;
        }
        return false;
    }

    function isValidVC(string memory vcId) external view returns (bool) {
        if (VCs[vcId].issuer != address(0)) {
            return !VCs[vcId].revoked;
        }
        bytes32 hashedId = keccak256(bytes(vcId));
        if (vcRecords[hashedId].issuer != address(0)) {
            return vcRecords[hashedId].active;
        }
        return false;
    }

    // --- Holder Signature Storage for Meta-Transactions ---

    function storeHolderSignature(bytes32 vpHash, bytes memory signature) public {
        require(holderSignatures[vpHash].holder == address(0), "Holder signature already stored");
        address holder = _msgSender();
        holderSignatures[vpHash] = HolderSignature(holder, signature);
        emit HolderSignatureStored(vpHash, holder);
    }

    function getHolderSignature(bytes32 vpHash) public view returns (address, bytes memory) {
        HolderSignature memory hs = holderSignatures[vpHash];
        return (hs.holder, hs.signature);
    }

    // --- Multi-Party Verification Verification ---

    function verify(
        string memory vcId,
        address issuer,
        bytes memory issuerSignature,
        bytes32 vpHash,
        address holder,
        bytes memory holderSignature
    ) public view returns (bool, string memory) {
        VC memory vc = VCs[vcId];
        if (vc.issuer == address(0)) {
            return (false, "VC does not exist");
        }
        if (vc.revoked) {
            return (false, "VC has been revoked");
        }
        if (vc.issuer != issuer) {
            return (false, "Mismatched issuer");
        }
        if (keccak256(vc.issuerSignature) != keccak256(issuerSignature)) {
            return (false, "Mismatched issuer signature");
        }

        HolderSignature memory hs = holderSignatures[vpHash];
        if (hs.holder == address(0)) {
            return (false, "Holder signature not found");
        }
        if (hs.holder != holder) {
            return (false, "Mismatched holder");
        }
        if (keccak256(hs.signature) != keccak256(holderSignature)) {
            return (false, "Mismatched holder signature");
        }

        return (true, "Verification successful");
    }

    /**
     * @notice Bulk verification endpoint to check multiple VCs in a single call.
     */
    function batchVerify(string[] memory vcIds) public view returns (bool[] memory results, bool[] memory revocations) {
        results = new bool[](vcIds.length);
        revocations = new bool[](vcIds.length);
        for (uint256 i = 0; i < vcIds.length; i++) {
            VC memory vc = VCs[vcIds[i]];
            results[i] = (vc.issuer != address(0));
            revocations[i] = vc.revoked;
        }
    }
}
