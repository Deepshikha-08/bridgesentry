// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";

contract WrappedToken is ERC20 {
    address public immutable deployer;
    address public minter;

    event MinterSet(address indexed minter);

    constructor() ERC20("Wrapped Test Token", "wTOK") {
        deployer = msg.sender;
    }

    /// @dev Fix found in manual review: originally anyone could call this first
    ///      (front-run the deployer) and make themselves the minter.
    function setMinter(address newMinter) external {
        require(msg.sender == deployer, "Only deployer");
        require(minter == address(0), "Minter already set");
        require(newMinter != address(0), "Zero minter");
        minter = newMinter;
        emit MinterSet(newMinter);
    }

    function mint(address to, uint256 amount) external {
        require(msg.sender == minter, "Only minter");
        _mint(to, amount);
    }
}
