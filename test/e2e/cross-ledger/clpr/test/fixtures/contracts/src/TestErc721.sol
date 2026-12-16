// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

interface ITestErc721 {
    function transferFrom(address from, address to, uint256 tokenId) external;
}

/// @dev Minimal self-contained ERC-721 core (no receiver callbacks), so the fixtures need no OpenZeppelin.
abstract contract TestErc721Base {
    string public name;
    string public symbol;
    mapping(uint256 => address) private _owners;
    mapping(address => uint256) public balanceOf;
    mapping(uint256 => address) public getApproved;
    mapping(address => mapping(address => bool)) public isApprovedForAll;

    event Transfer(address indexed from, address indexed to, uint256 indexed tokenId);
    event Approval(address indexed owner, address indexed approved, uint256 indexed tokenId);

    constructor(string memory _name, string memory _symbol) {
        name = _name;
        symbol = _symbol;
    }

    function ownerOf(uint256 tokenId) public view returns (address owner) {
        owner = _owners[tokenId];
        require(owner != address(0), "nonexistent token");
    }

    function approve(address to, uint256 tokenId) external {
        address owner = ownerOf(tokenId);
        require(msg.sender == owner || isApprovedForAll[owner][msg.sender], "not authorized");
        getApproved[tokenId] = to;
        emit Approval(owner, to, tokenId);
    }

    function setApprovalForAll(address operator, bool approved) external {
        isApprovedForAll[msg.sender][operator] = approved;
    }

    function transferFrom(address from, address to, uint256 tokenId) external {
        address owner = ownerOf(tokenId);
        require(owner == from, "wrong owner");
        require(
            msg.sender == owner || isApprovedForAll[owner][msg.sender] || getApproved[tokenId] == msg.sender,
            "not authorized"
        );
        require(to != address(0), "zero recipient");
        delete getApproved[tokenId];
        balanceOf[from] -= 1;
        balanceOf[to] += 1;
        _owners[tokenId] = to;
        emit Transfer(from, to, tokenId);
    }

    function _mint(address to, uint256 tokenId) internal {
        require(to != address(0), "zero recipient");
        require(_owners[tokenId] == address(0), "already minted");
        balanceOf[to] += 1;
        _owners[tokenId] = to;
        emit Transfer(address(0), to, tokenId);
    }

    function _burn(uint256 tokenId) internal {
        address owner = ownerOf(tokenId);
        delete getApproved[tokenId];
        balanceOf[owner] -= 1;
        delete _owners[tokenId];
        emit Transfer(owner, address(0), tokenId);
    }
}

/// @dev ERC-721 with open mint (source NFT).
contract TestErc721 is TestErc721Base {
    constructor(string memory _name, string memory _symbol) TestErc721Base(_name, _symbol) {}

    function mint(address to, uint256 tokenId) external {
        _mint(to, tokenId);
    }
}

/// @dev ERC-721 whose mint and burn only the bridge may call (wrapped NFT).
contract TestWrappedErc721 is TestErc721Base {
    address public immutable bridge;

    error NotBridge(address caller);

    constructor(string memory _name, string memory _symbol, address _bridge) TestErc721Base(_name, _symbol) {
        bridge = _bridge;
    }

    function mint(address to, uint256 tokenId) external {
        if (msg.sender != bridge) revert NotBridge(msg.sender);
        _mint(to, tokenId);
    }

    function burn(uint256 tokenId) external {
        if (msg.sender != bridge) revert NotBridge(msg.sender);
        _burn(tokenId);
    }
}
