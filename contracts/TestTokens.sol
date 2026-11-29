// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

// Test tokens only: anyone can mint. Each one misbehaves in a way real tokens do.

abstract contract Balances {
    event Transfer(address indexed from, address indexed to, uint256 value);

    mapping(address => uint256) public balanceOf;

    function mint(address to, uint256 value) external {
        balanceOf[to] += value;
        emit Transfer(address(0), to, value);
    }

    function _move(address to, uint256 value) internal {
        require(balanceOf[msg.sender] >= value, "balance");
        balanceOf[msg.sender] -= value;
        balanceOf[to] += value;
        emit Transfer(msg.sender, to, value);
    }
}

/// Behaves as ERC-20 says.
contract StandardToken is Balances {
    function transfer(address to, uint256 value) external returns (bool) {
        _move(to, value);
        return true;
    }
}

/// Returns nothing, like USDT on Ethereum.
contract NoReturnToken is Balances {
    function transfer(address to, uint256 value) external {
        _move(to, value);
    }
}

/// Reports failure by returning false: the transaction still succeeds and nothing moves.
contract FalseToken is Balances {
    function transfer(address, uint256) external pure returns (bool) {
        return false;
    }
}

/// Takes 1% on every transfer, so the recipient gets less than was sent.
contract FeeToken is Balances {
    function transfer(address to, uint256 value) external returns (bool) {
        uint256 fee = value / 100;
        balanceOf[msg.sender] -= fee;
        _move(to, value - fee);
        return true;
    }
}
