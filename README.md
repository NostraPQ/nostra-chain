<p align="center"><img src="banner.png" alt="nostra-chain: the node, the miner and the command-line wallet" width="100%"></p>

# nostra-chain

Nostra's own proof-of-work layer 1, where every payment needs two post-quantum signatures. This is the node, the
miner, a command-line wallet and their tests, for the Nostra mainnet `nostra-mainnet-1`. The same program still runs
the testnet with `--network testnet`.

```sh
curl -fsSL https://nostra.sh/install.sh | sh     # Mac and Linux (Windows: irm https://nostra.sh/install.ps1 | iex)
nostra wallet new                                # make a wallet: 24 backup words and a password
nostra mine                                      # mine N to it
nostra node --public                             # or run a node that helps the network grow
```

Version 1.2.8. Node.js 22 or later, nothing else.

**Real coins.** On the mainnet, N are real coins, and a payment can't be undone. Write down your 24 words and keep
them offline: nobody can bring a wallet back without them, and nobody from Nostra will ever ask for them. The code
has had no outside review yet. See [SECURITY.md](SECURITY.md) for how to report a bug, and the bug bounty.

## What the mainnet runs

The mainnet runs the same program as the testnet, with the mainnet's rules:

- **Real coins.** The mainnet's coin is N. It starts from its own first block, with no history from the testnet or any
  other chain. Testnet coins stay on the testnet and don't carry over.
- **The reward.** Each block pays its miner 89.18378994 N for the first four years, then half that for the next
  four, and so on. A quarter of every block's scheduled reward is burned: it is paid to no address. There is no
  reward after the halvings run out. The testnet pays a flat 10 a block.
- **The supply.** At most 1 billion: 500 million from mining (375 million to miners, 125 million burned) and a
  500 million reserve set aside in the first block for the bridge. The reserve has no address and no keys.
  From 1.2.0, from block 7,369, the bridge rule issues from it: 1 N for every 2 $NOSTRA locked in the bridge's vault
  on Robinhood Chain, in batches that 6 of its 8 signers sign. It started paused, and a resume signed by 6 opened it in
  block 7,393 (19 Dec 2026).
  The bridge code will be open source on GitHub.
  With the burn, fewer than 875 million can ever exist.
- **Bigger blocks.** Up to 4 MB, every 60 seconds. Miners fill 1 MB by default; `--fill` raises it up to 4 MB.
- **Fees.** The lowest fee a node takes is 0.001 N per 1,000 bytes: about 0.0113 N for a usual payment, 0.0132 N
  for an account's first. Every fee goes to the miner, whole.
- **Settled after 100 blocks**, about 100 minutes. The wallet and the explorer count the confirmations.
- **Steadier block times.** The difficulty follows the last 60 blocks, and a long wait counts for up to 20 block
  times, so the chain gets back to pace faster when a big miner leaves. A block dated too far behind is refused.
- **Safer against a fake chain.** Releases carry checkpoints: blocks every node agrees on and never leaves.
  The testnet has seven. The mainnet's newest is block 25,640, in 1.2.8 (block 5,820 from 1.2.0).
  A node refuses a far-away branch before spending any mining checks on it, and a node that keeps sending one is
  banned for a day. Block data is only fetched for a branch whose headers already show more work.
- **Encrypted links between nodes.** Nodes that both run 1.0.0 or later talk over a protected link: keys agreed with X25519
  and ML-KEM-768 together, every message sealed with ChaCha20-Poly1305, and each node proving its node key with an
  ML-DSA-65 signature. Older nodes still connect, over a plain link. Blocks and payments are checked the same way
  either way.
- **Nodes find each other.** A node asks the nodes it reached for more addresses and keeps the ones that worked,
  so it finds the network again without the seeds.
- **A disk alarm.** `chain/check.js` warns when the chain's disk has less than 5 GB free.
- **The same two signatures** on every payment: ML-DSA-65 and SLH-DSA-SHA2-128s. Key changes (new keys, same
  address) and keys stored once (published with an account's first payment) work from the first block, as on the
  testnet.
- **Ports 4200 and 4210.** The testnet keeps 4300 and 4310 and still runs with `--network testnet`.

## Two signatures on every payment

Every payment is signed twice, with two different kinds of maths:

- **ML-DSA-65** (FIPS 204), lattice-based.
- **SLH-DSA-SHA2-128s** (FIPS 205), hash-based: its security rests on SHA-256 alone.

A payment is valid only if both signatures are. Forging one means breaking both schemes at once. Both signatures
cover the network name and its genesis id, so a payment signed for the mainnet is invalid on the testnet, and the
other way round.

An address is `0x` and 64 hex characters: the SHA-256 fingerprint of the account's first pair of public keys. It is
Nostra's own chain, not EVM. An account can change both keys later and keep its address. The same wallet gives the
same address on the mainnet and the testnet.

## The mainnet in numbers

| | |
|---|---|
| Network | `nostra-mainnet-1` |
| Genesis id | `cb1732f5204bf3b933d01f6a96f822279ccd11bceceb9ca20cd7baae2af72967`. Your node shows the same one: `curl -s http://127.0.0.1:4210/api/status`, field `genesis` |
| Block time | 60 seconds, aimed for. Difficulty follows the last 60 blocks (LWMA), a wait counts for at most 20 block times, and it eases for a block 20 minutes or more late |
| Mining | Proof of work: scrypt (N=4096, r=8, p=1) up to block 17,179, RandomX from block 17,180. Fast mode takes about 2.7 GB of memory, 3 GB for a moment at each key change |
| Reward | 89.18378994 N a block to the miner for the first 2,102,400 blocks (about 4 years), then halving; 29.72792999 N a block burned. Spendable after 20 blocks |
| Supply | At most 1,000,000,000 N: 500 million from mining, 500 million reserve. Fewer than 875 million can ever exist |
| Block size | 4 MB at most. Miners fill 1 MB unless `--fill` says more |
| Payment sizes | 13,210 bytes with the public keys (an account's first payment), 11,258 bytes once the keys are on chain; key changes 13,206 or 15,158 |
| Lowest fee | 0.001 N for each 1,000 bytes: about 0.0113 N a payment, 0.0132 N for the first. Blocks take the best fee per byte first, and every fee goes to the miner |
| Settled | 100 confirmations, about 100 minutes |
| Ports | 4200 for other nodes, 4210 for the local API (it only listens on `127.0.0.1`) |
| Seed nodes | `seed1.nostra.sh:4200`, `seed2.nostra.sh:4200`, `seed3.nostra.sh:4200` |

The testnet keeps its own numbers: `nostra-testnet-1`, 10 N a block, 1 MB blocks, RandomX since block 16,100,
0.0001 N per 1,000 bytes, 7 confirmations, ports 4300 and 4310, seed `nostra.sh:4300`. The full consensus rules of both are in
[docs/protocol.md](docs/protocol.md).

## Check the rules yourself

| Rule | In the code | The test that checks it |
|---|---|---|
| At most 1,000,000,000 N: a mining schedule of 500 million and a reserve of 500 million. `supplyLimit()` adds them up to 999,999,999.646304 | [`chain/rules.js` line 78](chain/rules.js#L78) | [`mainnet.test.js`](chain/test/mainnet.test.js): "mainnet has the decided rules and its own first block, and the rehearsal had the same rules" |
| A quarter of every block's scheduled reward is burned, rewards halve every 2,102,400 blocks, and there is no tail | `MAINNET_REWARD`, [`chain/rules.js` line 41](chain/rules.js#L41) | [`chain.test.js`](chain/test/chain.test.js): "mainnet burns a quarter of each block reward, halves every 2,102,400 blocks and has no tail" |
| 500 million N in reserve, with no address and no keys. Only the bridge rule issues from it, from block 7,369 | `MAINNET_RESERVE`, [`chain/rules.js` line 47](chain/rules.js#L47) | [`mainnet.test.js`](chain/test/mainnet.test.js): "the reserve is a number in the rules: no account holds it, and every coin on the chain was mined" |
| The bridge issues only batches signed by 6 of its 8 signers, with both signatures each, in lock order, at most 50,000,000 N released in any 1,440 blocks, after a 30-block wait that 2 signers can pause | `applyRelease`, [`chain/bridge.js` line 235](chain/bridge.js#L235) | [`bridge-rule.test.js`](chain/test/bridge-rule.test.js): "R27 keys 0–4 alone can neither release nor resume", "R11 daily limit", "R14 pause needs 2 real signers" |

`npm test` runs these and every other test (see [Run the tests](#run-the-tests)). Only these two files, in under a minute:
`node --test chain/test/chain.test.js chain/test/mainnet.test.js`. The files in `chain/`, apart from the tests,
`README.md` and `measure.js`, are the ones in the release archive, byte for byte. To build the archives yourself and compare
them with the published sums (Python 3.8 or later, nothing else):

```sh
python3 release/build.py
```

## Mine

You need Node.js 22 or later ([nodejs.org](https://nodejs.org), or `brew install node` on a Mac). Then, on a Mac or
Linux:

```sh
curl -fsSL https://nostra.sh/install.sh | sh
```

A bare Linux system may have no curl. On Debian or Ubuntu, add it first: `sudo apt install curl ca-certificates`.

From block 17,180 the mainnet mines with RandomX. A computer with 4 GB of memory or more mines in fast mode (a 2 GB
table, about 2.7 GB for the whole miner); one with less mines in light mode (about 700 MB in all), at about a sixth of the speed. From
1.2.5 it also takes light mode when Linux has less than about 2.8 GB left for it, also under a limit of its service or container, and
`nostra mine --light` always does. The live screen says which. A node that doesn't mine needs about 400 MB from block 17,180 on, and
about 660 MB once the RandomX key has changed.

To update later (from 1.2.1): `nostra update`. It reads the newest version from nostra.sh, checks the archive against
[SHA256SUMS-mainnet](SHA256SUMS-mainnet) and keeps your chain and your wallet; `nostra update --check` only says
whether there is a newer release. On Windows it changes nothing and gives you the installer line to run again: stop
your node or miner first (Windows can't replace files a running node uses), then run it, then start the node again.

On Windows, in PowerShell (no admin rights needed):

```powershell
irm https://nostra.sh/install.ps1 | iex
```

The installer checks your Node.js, downloads the release archive, prints its SHA-256 and refuses it if it doesn't
match [SHA256SUMS-mainnet](SHA256SUMS-mainnet), and puts it in `~/nostra` (Windows: `%USERPROFILE%\nostra`). If you
already had the testnet there, your wallet and your testnet chain stay. Open a new terminal, then make a wallet (it
shows your 24 backup words and asks for a password of at least 16 characters, which encrypts its keys) and start
mining:

```sh
nostra wallet new
nostra mine
```

`nostra mine` mines to your wallet; `nostra mine <address>` mines to any address. It joins the mainnet through the
seed nodes, mines with all cores but one (`nostra mine --threads 1` to use one), and keeps the chain in
`~/nostra/data`. Ctrl+C stops it and the next start continues from there. If it stops because of an error, it starts
again by itself after 10 seconds.

In a terminal, mining shows a live screen right away, with a progress bar while it syncs: hashrate with a graph of
the last 30 minutes, height, peers, difficulty, the expected time to your next block, payments waiting, N earned and
spendable, the next reward to unlock, the newest blocks, and a log where every block and event has its time. Add
`--plain` for plain log lines (they're also used automatically under systemd or when the output goes to a file).

Mining pauses by itself while your node has no other node to talk to, so you never mine a branch of your own.

```sh
nostra wallet overview                # every wallet on this computer, with its balance
nostra wallet balance                 # what you have, and what you can spend now
nostra wallet send <address> <amount> # shows the payment, asks first, then follows it into a block
nostra wallet receive                 # your address, with a QR code
nostra wallet history                 # payments in and out, each with its id
nostra tx <id>                        # one payment, with both signatures checked on your computer
nostra wallet export-backup --words   # your 24 backup words, to write down
nostra watch                          # the live screen of a node that's already running
```

Add `--json` to any wallet command for output a script can read, and `--network testnet` to any command for the
testnet. Every command and option is in [chain/README.md](chain/README.md).

Your keys never leave your computer: every payment is signed here with both post-quantum signatures, and only the
signed payment is sent. On the mainnet the wallet uses the node on this computer (port 4210), or one you name with `--api` (a port, or an
https address). It never falls back to a public API there: `--api public` is the testnet's, for `--network testnet` only.

## Run a node

A node that doesn't mine still helps the network grow: it keeps a full copy of the chain, checks every block and
payment, and passes them on to other nodes. It needs no wallet:

```sh
nostra node --public
```

`--public` lets nodes on other computers connect to yours: open port 4200 (TCP) in your router or firewall. Without it,
your node only connects out. A public node takes up to 64 nodes connecting in; `--places 200` raises that. On a
server, the guide at [docs.nostra.sh](https://docs.nostra.sh) shows how to keep it running with systemd. A node needs
the disk for the chain: `node chain/check.js` warns when less than 5 GB is free.

Links to other nodes on 1.0.0 or later are encrypted by default. `--links require` takes encrypted links only, `--links off`
none.

Add `--reward 0x<your address>` and your node announces that address. The chain pays for blocks and for nothing else:
a node that doesn't mine gets no reward from the chain.

### Veil mode (through Tor)

Veil mode keeps your home address private from the other nodes. `--proxy socks5h://127.0.0.1:9050` makes your node reach
other nodes only through a SOCKS5 proxy, such as Tor on its usual port. Other nodes then see the proxy's address, not yours.
It is off unless you add it, and it does not go with `--public`. The proxy looks the names up, so your computer does not ask
a DNS server for them, and the node never dials another node directly. A node on your own computer is never sent through
the proxy. If the proxy is not running, the node says so once and keeps trying.

From 1.2.2, with `--proxy` and no `--peer`, the node finds the network through our seeds' onion addresses (Tor onion
services), and it only tries onion addresses: many servers, ours too, take no connections from Tor's exits. Through Tor
a new node needs about 25 minutes to load the chain; the screen says how far it is and about how long is left.

```sh
nostra mine <your address> --proxy socks5h://127.0.0.1:9050
```

It does not hide that you mine: the address that gets the reward is in every block you find, and every payment is public.
It covers this node's connections to other nodes. A wallet that uses a node on another computer (`--api https://...`)
connects to that node directly.

### Without the installer

The same code runs straight from this repository, with nothing to install:

```sh
git clone https://github.com/NostraPQ/nostra-chain.git
cd nostra-chain/chain
node wallet.js new
node start.js --mine <your address>
```

The mainnet and its seed nodes are the defaults. Check a node with `curl -s http://127.0.0.1:4210/api/status`:
`network` must be `nostra-mainnet-1`, `genesis` must be the published id, and `synced` turns `true` once it has
caught up.

To let other nodes connect to yours, add `--public` and open port 4200. Every option, the wallet commands and the API
routes are listed in [chain/README.md](chain/README.md). To try it on one computer without a public network, add
`--network local` (5-second blocks on a private local network).

## Check the download

The installer checks the archive for you. To check it yourself, compare the archive's SHA-256 with
[SHA256SUMS-mainnet](SHA256SUMS-mainnet) in this repository and at `https://nostra.sh/releases/SHA256SUMS-mainnet`:
both copies must say the same.

## Run the tests

From the repository folder:

```sh
npm test
```

604 tests, and all 604 pass, in about 30 minutes on a laptop. Every push also runs them on GitHub: see the
[Actions page](https://github.com/NostraPQ/nostra-chain/actions). They cover the payment formats and both signatures,
NIST's ACVP known answers for ML-DSA-65 and SLH-DSA-SHA2-128s, fuzzed payments, blocks and peer messages, replay
across networks, double spends, reorganisations and the private-miner attack, difficulty on both networks' numbers,
the reward schedule and the burn, fees, the API, the wallet commands, encrypted links and finding nodes, several
nodes talking to each other on this computer (splits, bans, connection limits, a miner that is cut off and rejoins),
checkpoints, catching up from a far-away node, the command line, and the live screen. The node tests use ports 4300
to 4400 on `127.0.0.1`, so stop a local node first.

## Layout

- `chain/`: the node (`start.js`), wallet (`wallet.js`), live screen (`watch.js`), consensus code and tests.
- `nostra`, `nostra.cmd`: the `nostra` command for Mac and Linux, and for Windows.
- `vendor/`: the signature and hash code, copied from Paul Miller's noble libraries (MIT), with only the import
  paths changed. See
  [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
- `docs/protocol.md`: the consensus rules.
- `SHA256SUMS-mainnet`: the sums of the release archives, 1.2.8, 1.2.6, 1.2.5, 1.2.4, 1.2.3, 1.2.2, 1.2.1, 1.2.0, 1.1.0, 1.0.1 and 1.0.0.
- `release/build.py`: builds this version's archives again from this repository.

## Licence

MIT. See [LICENSE](LICENSE).
