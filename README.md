# nostra-chain

Nostra's own proof-of-work layer 1, where every payment needs two post-quantum signatures. This is the node, the
miner, a command-line wallet and their tests: **the code the mainnet starts from**. The mainnet hasn't started, so this
code runs the public testnet, `nostra-testnet-1`. [Check the mainnet's rules yourself](#check-the-mainnets-rules-yourself).

```sh
curl -fsSL https://nostra.sh/install.sh | sh     # Mac and Linux (Windows: irm https://nostra.sh/install.ps1 | iex)
nostra mine <address>                            # mine testnet N (nostra wallet new makes an address)
nostra node --public                             # or run a node that helps the network grow
```

**Testnet software.** Testnet N are for testing only. Links between two nodes that run this version are
encrypted, links to older nodes are not. The code has had no outside review. See [SECURITY.md](SECURITY.md).

Version 0.9.9, the release candidate for 1.0.0. Node.js 22 or later, nothing else. The installer gives 0.3.4, the testnet's release, until the mainnet starts.
Nodes of both versions run the same testnet together.

New since 0.3.4:

- **The mainnet's rules**, in `chain/rules.js`: the halving reward with a quarter burned and no tail, the 500 million
  reserve, blocks of up to 4 MB, a difficulty that follows the last 60 blocks. The testnet keeps its own rules.
- **Encrypted links between nodes.** Keys agreed with X25519 and ML-KEM-768 together, every message sealed with
  ChaCha20-Poly1305, and each node proving its node key with an ML-DSA-65 signature.
- **Nodes find each other.** A node asks the nodes it reached for more addresses and keeps the ones that worked.
- **Safer against a fake chain.** A node refuses a far-away branch before it spends any mining check on it. Two more
  testnet checkpoints.
- **A count of refused tries:** payments a node refused because they didn't have two valid signatures.

## Two signatures on every payment

Every payment is signed twice, with two different kinds of maths:

- **ML-DSA-65** (FIPS 204), lattice-based.
- **SLH-DSA-SHA2-128s** (FIPS 205), hash-based: its security rests on SHA-256 alone.

A payment is valid only if both signatures are. Forging one means breaking both schemes at once. Both signatures
cover the network name and its genesis id, so a payment signed for the testnet is invalid on any other network.

An address is `0x` and 64 hex characters: the SHA-256 fingerprint of the account's first pair of public keys. It is
Nostra's own chain, not EVM. An account can change both keys later and keep its address.

## The testnet in numbers

| | |
|---|---|
| Network | `nostra-testnet-1` |
| Genesis id | `881fecc45740a67df2500d23f90f1b94585047bb95a993954d31859586539826` |
| Block time | 60 seconds, aimed for. Difficulty follows the last 90 blocks (LWMA), and eases for a block 20 minutes or more late |
| Mining | Proof of work, scrypt (N=4096, r=8, p=1) |
| Reward | 10 testnet N a block, spendable after 20 blocks |
| Block size | 1 MB at most |
| Payment sizes | 13,210 bytes with the public keys (an account's first payment), 11,258 bytes once the keys are on chain; key changes 13,206 or 15,158 |
| Lowest fee | 0.0001 N for each 1,000 bytes. Blocks take the best fee per byte first, and every fee goes to the miner |
| Confirmations | A connected node never rewrites more than 6 of its own blocks, so 7 confirmations are final |
| Checkpoints | Block ids at heights 500, 1,000, 1,500, 2,000, 2,300, 3,110 and 3,350 are fixed in `chain/rules.js`. A chain that differs there is refused |
| Ports | 4300 for other nodes, 4310 for the local API (it only listens on `127.0.0.1`) |
| Seed node | `nostra.sh:4300` |

The full consensus rules are in [docs/protocol.md](docs/protocol.md).

## Mainnet

The mainnet isn't live yet. Its reward rule is decided, and the testnet doesn't use it:

- **Supply:** capped at 1,000,000,000 coins. A quarter of every block reward is burned, so the cap is never
  reached. There is no tail reward.
- **Two halves:** 500 million held for $NOSTRA holders through the bridge, at 2 $NOSTRA for 1 coin, and 500 million
  mined.
- **Block reward:** starts at about 119 coins a block and halves every 2,102,400 blocks (4 years). Three quarters
  of every reward go to the miner and a quarter is burned.
- **Fees:** all go to the miner. Fees are never burned.
- **Mining:** scrypt, with a planned switch to RandomX after the mainnet starts.

No rule pays out of the reserve yet. Opening the bridge needs an upgrade that every node has to take.

## Check the mainnet's rules yourself

| Rule | In the code | The test that checks it |
|---|---|---|
| At most 1,000,000,000 coins: a mining schedule of 500 million and a reserve of 500 million. `supplyLimit()` adds them up to 999,999,999.646304 | [`chain/rules.js` line 70](chain/rules.js#L70) | [`chain.test.js`](chain/test/chain.test.js): "mainnet burns a quarter of each block reward, halves every 2,102,400 blocks and has no tail" |
| A quarter of every block's scheduled reward is burned, rewards halve every 2,102,400 blocks, and there is no tail | `MAINNET_REWARD`, [`chain/rules.js` line 33](chain/rules.js#L33) | The same test, and "a block on mainnet rules pays the miner three quarters of the reward and every fee" |
| 500 million coins in reserve, with no address and no keys | `MAINNET_RESERVE`, [`chain/rules.js` line 39](chain/rules.js#L39) | [`mainnet.test.js`](chain/test/mainnet.test.js): "the reserve is a number in the rules: no account holds it, and every coin on the chain was mined" |

`npm test` runs these and every other test. Only these two files, in under a minute:
`node --test chain/test/chain.test.js chain/test/mainnet.test.js`.

The start time is the one value left empty: `MAINNET_START`, [`chain/rules.js` line 197](chain/rules.js#L197). The 1.0.0 release sets it, makes
the mainnet the default network and carries the version 1.0.0. It is published with its checksums when the mainnet
starts. The rest of `chain/rules.js` stays as it is here.

## Mine on the testnet

You need Node.js 22 or later ([nodejs.org](https://nodejs.org), or `brew install node` on a Mac). Then, on a Mac or
Linux:

```sh
curl -fsSL https://nostra.sh/install.sh | sh
```

On Windows, in PowerShell:

```powershell
irm https://nostra.sh/install.ps1 | iex
```

The installer checks your Node.js, downloads the release archive, prints its SHA-256 and refuses it if it doesn't
match, and puts it in `~/nostra`. Open a new terminal, then make a wallet (it asks for a password of at least 16
characters, which encrypts its keys) and start mining:

```sh
nostra wallet new
nostra mine
```

`nostra mine` mines to your wallet; `nostra mine <address>` mines to any address. It joins the testnet through the
seed node `nostra.sh:4300`, mines with all cores but one (`nostra mine --threads 1` to use one), and keeps the chain in
`~/nostra/data`. Ctrl+C stops it and the next start continues from there. If it stops because of an error, it starts
again by itself after 10 seconds.

In a terminal, mining shows a live screen right away, with a progress bar while it syncs: the Nostra mark, hashrate
with a graph of the last 30 minutes, height, peers, difficulty, the expected time to your next block, payments
waiting, N earned and spendable, the next reward to unlock, the block being mined, the newest blocks sliding into
the chain, and a log where every block and event has its time. Blocks your node mined say **★ this node**; blocks
from another node mining to the same address say **same address**. Add `--plain` for plain log lines (they're also
used automatically under systemd or when the output goes to a file).

Mining pauses by itself while your node has no other node to talk to, so you never mine a branch of your own.

```sh
nostra wallet overview                # every wallet on this computer, with its balance
nostra wallet balance                 # what you have, and what you can spend now
nostra wallet send <address> <amount> # shows the payment, asks first, then follows it into a block
nostra wallet receive                 # your address, with a QR code
nostra wallet history                 # payments in and out, each with its id
nostra tx <id>                        # one payment, with both signatures checked on your computer
nostra wallet new --name savings      # a second wallet (nostra wallet list, nostra wallet use savings)
nostra wallet export-backup --words   # your 24 backup words, to write down
nostra watch                          # the live screen of a node that's already running
```

Add `--json` to any wallet command for output a script can read. Every command and option is in
[chain/README.md](chain/README.md).

The wallet works without a node of your own. When no node runs on this computer, or yours is still catching up,
it asks the public testnet API at `wallet.nostra.sh`. Your keys never leave your computer: every payment is signed
here with both post-quantum signatures (ML-DSA-65 and SLH-DSA), and only the signed payment is sent.

```sh
nostra wallet restore                 # bring a wallet back from its 24 words
nostra wallet balance --api public    # always ask the public testnet API
nostra wallet balance --api 4310      # ask the node on this computer, on that API port
```

## Run a node

A node that doesn't mine still helps the network grow: it keeps a full copy of the chain, checks every block and
payment, and passes them on to other nodes. It needs no wallet:

```sh
nostra node --public
```

`--public` lets nodes on other computers connect to yours: open port 4300 (TCP) in your router or firewall. Without it,
your node only connects out. The live screen shows peers, height, whether it's synced, the blocks it has passed on
and uptime. A public node takes up to 64 nodes connecting in; `--places 200` raises that. On a server, the guide at
[docs.nostra.sh](https://docs.nostra.sh) shows how to keep it running with systemd.

Add `--reward 0x<your address>` and your node announces that address for node rewards. The seed node counts the time
a node was up for it: connected, caught up with the chain, and able to hand over any block it is asked for. The time
is a total, so a restart doesn't lose it, and one home network counts for one address at a time. Anyone can see the
address and its time. Where your node is can't be seen: the count keeps no IP address.

### Without the installer

The same code runs straight from this repository, with nothing to install:

```sh
git clone https://github.com/NostraPQ/nostra-chain.git
cd nostra-chain/chain
node wallet.js new
node start.js --mine <your address>
```

The testnet and its seed node are the defaults. Check a node with `curl -s http://127.0.0.1:4310/api/status`:
`network` must be `nostra-testnet-1`, `genesis` must be the id above, and `synced` turns `true` once it has caught up.

To let other nodes connect to yours, add `--public` and open port 4300. Every option, the wallet commands and the API
routes are listed in [chain/README.md](chain/README.md). To try it on one computer without the testnet, add
`--network local` (5-second blocks on a private local network).

## Run the tests

From the repository folder:

```sh
npm test
```

269 tests, and all 269 pass, in about 13 minutes on a laptop. Every push also runs them on GitHub: see the
[Actions page](https://github.com/NostraPQ/nostra-chain/actions). They cover the payment formats and both signatures, NIST's ACVP known answers for
ML-DSA-65 and SLH-DSA-SHA2-128s, fuzzed payments, blocks and peer messages, replay across networks, double spends,
reorganisations and the private-miner attack, difficulty, fees, the faucet, the API, the wallet commands, several
nodes talking to each other on this computer (splits, bans, connection limits, a miner that is cut off and rejoins),
checkpoints, catching up from a far-away node, the reward address a node announces and the seed node's count,
the command line, and the live screen. The node tests use ports 4300
to 4400 on `127.0.0.1`, so stop a local node first.

## Layout

- `chain/`: the node (`start.js`), wallet (`wallet.js`), live screen (`watch.js`), consensus code and tests.
- `nostra`, `nostra.cmd`: the `nostra` command for Mac and Linux, and for Windows.
- `vendor/`: the signature and hash code, copied unchanged from Paul Miller's noble libraries (MIT). See
  [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
- `docs/protocol.md`: the consensus rules.

## Licence

MIT. See [LICENSE](LICENSE).
