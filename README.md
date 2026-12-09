# nostra-chain

Nostra's own proof-of-work layer 1, where every payment needs two post-quantum signatures. This is the node, the
miner, a command-line wallet and their tests, as they run on the public testnet `nostra-testnet-1`.

```sh
curl -fsSL https://nostra.sh/install.sh | sh     # Mac and Linux (Windows: irm https://nostra.sh/install.ps1 | iex)
nostra mine <address>                            # mine testnet N (nostra wallet new makes an address)
nostra node --public                             # or run a node that helps the network grow
```

**Testnet software.** Testnet N are for testing only. Links between nodes are not encrypted yet, and the code has
had no outside review. See [SECURITY.md](SECURITY.md).

Version 0.3.4. Node.js 22 or later, nothing else.

New in 0.3.4:

- **A reward address for your node.** `nostra node --reward 0x<your address>` tells the nodes yours connects to which
  address you chose for node rewards. The testnet's seed node counts how long each address has had a node up, and
  the explorer shows it. The count keeps no IP address.
- **A leaderboard for miners.** `GET /api/miners?from=…&to=…` gives the blocks each address found between two times.
- **Older nodes keep working.** A 0.3.4 node only sends its new message to nodes that know it, so older
  versions still connect and sync.

New in 0.3.3:

- **Terminal wallet.** Several named wallets, an overview of all of them, a send that shows the payment and follows
  it into a block, `nostra tx <id>` to look up any payment and check both of its signatures on your own computer,
  and `--json` on every command for scripts.
- **Checkpoints.** The testnet's block ids at five heights are in the code. A node refuses any chain that differs
  from them, however much work it carries.
- **Faster catching up.** A new node asks for 16 blocks ahead of the one it is checking.
- **More places.** A public node takes 64 nodes connecting in (`--places` changes it).
- **Faucet limits survive a restart.** The node reads who had a gift today from the chain itself.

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
| Checkpoints | Block ids at heights 500, 1,000, 1,500, 2,000 and 2,300 are fixed in `chain/rules.js`. A chain that differs there is refused |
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

`MAINNET_REWARD` in this version's `chain/rules.js` is an older draft of that rule: the same first reward and
halving, a tail of 2 coins a block, and no burn. No network uses it. The code for the rule above comes with a
later release.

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

170 tests, about 10 minutes. They cover the payment formats and both signatures, NIST's ACVP known answers for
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
