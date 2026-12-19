# Nostra 1.2.2

Nostra's own proof-of-work blockchain: blocks of up to 4 MB every 60 seconds, scrypt mining up to block 17,179 and RandomX from block 17,180, and two post-quantum
signatures (ML-DSA-65 and SLH-DSA-SHA2-128s) on every payment. This release runs the mainnet, which started at
2026-12-14T14:38:05Z. It carries a checkpoint: a node of this version never leaves the chain up to that block.

| Command | What it does |
|---|---|
| `nostra wallet new` | Makes a wallet, locked with your password, with 24 backup words |
| `nostra mine` | Mines to your wallet. `nostra mine 0x...` mines to any address |
| `nostra node` | Runs a node without mining. `--public` lets other nodes connect: open TCP port 4200 |
| `nostra wallet balance` | Your balance, what can be spent now, and blocks mined |
| `nostra help` | Every option |

A node joins through seed1, seed2 and seed3.nostra.sh on port 4200. A node alone doesn't mine: it waits until it
reaches another node. A mining reward can be spent 20 blocks after its block, and a payment counts as settled after
100 blocks. Ctrl+C stops it, and the next start carries on from where it stopped.

Your testnet chain and wallet are kept; `--network testnet` still runs the testnet (port 4300).
