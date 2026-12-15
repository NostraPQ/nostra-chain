# Nostra protocol (version 1, release 1.0.1)

The consensus rules of the Nostra chain, as built in `chain/`. Every node must follow these exactly; a node that
follows different rules is on a different chain. Where this text and the code disagree, the code (`chain/rules.js`,
`payment.js`, `block.js`, `chain.js`, `difficulty.js`) is what runs, and this text must be fixed.

All numbers are unsigned and big-endian. `||` joins bytes. `sha256` is SHA-256. Text is UTF-8. "Units" are the
smallest amount: 1 N = 100,000,000 units.

## 1. Networks

| | `mainnet` | `testnet` | `local` | `instant` (tests only) |
|---|---|---|---|---|
| Name (signed in everything) | `nostra-mainnet-1` | `nostra-testnet-1` | `nostra-local` | `nostra-instant` |
| Target block time | 60 s | 60 s | 5 s | 60 s |
| Starting work (tries per block) | 2,048 | 2,048 | 100 | 1 |
| Earliest block time | the start, `MAINNET_START` in `rules.js` | 1796256000 | same as testnet | same as testnet |
| Reward | halving, a quarter burned (section 8) | 10 N, flat | 10 N, flat | 10 N, flat |
| Biggest block | 4,000,000 bytes | 1,000,000 bytes | 1,000,000 | 1,000,000 |
| Difficulty follows | the last 60 blocks | the last 90 blocks | 90 | 90 |
| Longest wait counted | 20 block times | 6 block times | 6 | 6 |
| Reserve set aside at the first block | 500,000,000 N | none | none | none |
| Easing counted from | the newest of the last 11 blocks | the parent | the parent | the parent |
| A block's time may be behind the newest of the last 11 by | at most 600 s | no limit | no limit | no limit |
| Ports (nodes, local API) | 4200, 4210 | 4300, 4310 | 4300, 4310 | not used |
| Seeds | `seed1.nostra.sh:4200`, `seed2.nostra.sh:4200`, `seed3.nostra.sh:4200` | `nostra.sh:4300` | none | none |

`easiest = 2^256 / startWork - 1`. No target may be above it.

The program runs the mainnet unless told otherwise. `--network testnet` runs the testnet. Ports and seeds are not
rules: they are where a node listens and whom a new node dials first. The release also names
`rehearsal` (`nostra-rehearsal-1`, ports 4250/4260): the rehearsal network run before the mainnet's start, with the
mainnet's rules and its own first block. It ends shortly after the mainnet's start.

## 2. Addresses

```
address = sha256("Nostra address v1\n" || ML-DSA-65 public key (1,952 bytes) || SLH-DSA-SHA2-128s public key (32 bytes))
```

Written as `0x` and 64 lowercase hex characters. The address never changes, even after key changes: it is always the
fingerprint of the account's first keys. The same keys give the same address on every network.

## 3. Payments

Each payment starts with a version byte, which fixes its form and size. Fields are in this order, with no gaps.
Signatures always come last: the ML-DSA-65 signature (3,309 bytes), then the SLH-DSA-SHA2-128s signature (7,856 bytes).

| Version | Kind | Signed fields (bytes) | Signed size | Total |
|---|---|---|---|---|
| 1 | payment | version 1, ML-DSA key 1952, SLH-DSA key 32, to 32, amount 8, fee 8, counter 8 | 2,045 | 13,210 |
| 2 | payment | version 1, from 32, to 32, amount 8, fee 8, counter 8 | 93 | 11,258 |
| 3 | key change | version 1, from 32, generation 4, new ML-DSA key 1952, new SLH-DSA key 32, fee 8, counter 8 | 2,041 | 13,206 |
| 4 | key change | version 1, ML-DSA key 1952, SLH-DSA key 32, generation 4, new ML-DSA key 1952, new SLH-DSA key 32, fee 8, counter 8 | 3,993 | 15,158 |

Every form ends its signed fields with `expires` (4 bytes): the last block height it may go into, or 0 for never.
The table leaves it out of the field lists, but includes it in the sizes.

**Labels.** Versions 1: `Nostra payment v1`. 2: `Nostra payment v2`. 3 and 4: `Nostra key change v1`.

**Signed message.** Both signatures sign exactly:

```
message = label || "\n" || network name || "\n" || genesis id (32 bytes) || signed fields
```

The genesis id commits to every consensus setting (section 4), so a signature is valid on one network only. A payment
signed for the testnet is refused on the mainnet, and the other way round.

**Id.** `id = sha256(message)`. Signatures are left out, so signing the same payment again gives the same id.

**Sender.** For versions 1 and 4, `from` is the address of the keys it carries. For 2 and 3, `from` is the named address.

**Checks that need no chain** (failing any one makes the payment, and any block holding it, invalid):

- the version is 1 to 4, and the length is exactly the size for that version;
- a payment's amount is above zero;
- a version 4 key change has generation 0;
- a key change's new keys differ from the keys it carries.

**Signatures.** A payment is valid only if *both* signatures verify, under FIPS 204 (ML-DSA-65, pure, empty context)
and FIPS 205 (SLH-DSA-SHA2-128s, pure, empty context), over `message`, with the signing keys (section 6). There is no
other way to authorise anything.

## 4. Blocks

```
header (117 bytes) = version 1 (1) || height (4) || previous id (32) || payments hash (32) || miner address (32) || time (8) || nonce (8)
block              = header || payment || payment || ...
```

- `id = sha256("Nostra block v1\n" || header)`.
- `payments hash = sha256("Nostra block payments v1\n" || every payment byte after the header)`.
- The genesis block has no bytes. Height 0, time = the earliest block time, work 0. It holds no N. Its id is the
  sha256 of one of two texts, with every number written in decimal and `\n` between the parts:
  - **v1**, for a network with the testnet's block size, difficulty numbers, no reserve, no burn and neither time rule:
    `"Nostra genesis v1\n" name, blockSeconds, easiest, startTime, first, halving, tail`.
    Testnet: `881fecc45740a67df2500d23f90f1b94585047bb95a993954d31859586539826`.
  - **v2**, for every other network, the mainnet among them: the same parts after `"Nostra genesis v2\n"`, then
    `maxBlockSize, difficultyBlocks, longestWait, reserve (units), "newest" or "parent", maxBehind or "none", burn`.
    Mainnet: `cb1732f5204bf3b933d01f6a96f822279ccd11bceceb9ca20cd7baae2af72967`.

So the reward schedule, the burn, the reserve, the block size and the difficulty numbers are all part of the first
block's id. A node with any one of them different is on another network.

A block is valid if, in this order:

1. the header is 117 bytes, version 1, and the time fits in 53 bits;
2. the whole block is at most the network's biggest block (section 1), and the payments, each sized by its version
   byte, fill the body exactly;
3. the payments hash matches;
4. every payment passes the checks that need no chain;
5. its parent is known and valid, and its height is the parent's plus one;
6. its time is at least one second after the median time of the last 11 blocks (the parent and up to 10 before it).
   On a network with `maxBehind` (the mainnet: 600 s), it is also at least the newest of those 11 times less
   `maxBehind`. So a miner with most of the power can't walk the chain's clock far behind real time;
7. its time is at most 600 seconds ahead of the node's clock. A block that fails only this is not invalid: it may be
   tried again later;
8. `scrypt(password = header, salt = header, N = 4096, r = 8, p = 1, length 32)`, read as a 256-bit number, is at or
   below the target for its height (section 7);
9. applied to its parent's state in order, every payment follows the state rules (section 6).

A block that fails 4, 6, 8 or 9 is remembered as broken, and so is every block built on it.

## 5. State

Each account (by address) has:

- `balance`: spendable units;
- `counter` (nonce): the number of payments and key changes it has made;
- `keys`: every key pair it has used, oldest first. Empty until its first payment or key change.
  `generation` is `keys.length - 1`, or 0 when empty.

Accounts that were never touched have balance 0, counter 0 and no keys.

The reserve (section 8) is not an account. It has no address and no keys, so no payment can move it.

## 6. Applying a block

For each payment in order, against the state as left by the payments before it:

1. **Counter:** must equal the sender's counter. **Expiry:** if `expires` isn't 0, the block's height must be at most `expires`.
2. **Funds:** the sender's balance must be at least amount + fee.
3. **Keys:**
   - if it carries keys (versions 1 and 4): when the account has keys, the carried keys must equal its current keys
     (so after a key change, the first keys are refused); when it has none, the carried keys are stored as generation 0;
   - if it names its sender (versions 2 and 3): the account must have keys, and its current keys are the signing keys.
4. **Signatures:** both must verify with the signing keys.
5. **Key change:** its generation must equal the account's generation (after step 3), and its new keys must not equal
   any keys the account used before. The new keys are added; they are the current keys from the next payment on,
   including later payments in the same block.
6. **Effect:** the sender's balance falls by amount + fee and its counter rises by one. A payment's amount is added to
   the receiver. A key change moves no N.

Then the miner of the block `REWARD_WAIT - 1 = 19` blocks below receives that block's reward (section 8: the
scheduled amount less the burn) plus all its fees. So a block's reward and fees can be spent from the 20th block after
it on. The burned part is paid to no one.

If any payment breaks a rule, the whole block is invalid and the state is as before it.

## 7. Difficulty and fork choice

**Work.** `work(target) = 2^256 / (target + 1)`, the average tries a target takes. A chain's work is the sum over its blocks.

**Target** for the block after `parent`. LWMA over `N` blocks (`difficultyBlocks`: 60 on the mainnet, 90 on the
testnet), with a wait counted as at most `L` block times (`longestWait`: 20 on the mainnet, 6 on the testnet). Whole
numbers; divisions round down.

- Take up to `N + 1` blocks ending at `parent` (heights above 0). With fewer than 2, the target is `easiest`.
- `T` = target block time. Missing blocks (`m = N + 1 - count`) count as on time at the starting work:
  `weight = m`, `seconds = T * m * (m + 1) / 2`, `work = work(easiest) * m`.
- For each block after the oldest taken, oldest first: `ended = max(time, previous ended + 1)`, `took = ended - previous ended`,
  `weight += 1`, `seconds += weight * min(took, L * T)`, `work += that block's difficulty`.
- `expected = T * weight * (weight + 1) / 2`. If `seconds < expected / 10`, set `seconds = expected / 10`.
- `difficulty = work * expected / (weight * seconds)`, at least 1. `target = min(2^256 / difficulty - 1, easiest)`.

**Emergency easing** (for when most miners leave at once). For a block at height 2 or more, `gap` is its time less
the parent's time. On a network with `easeFromNewest` (the mainnet), `gap` is counted from the newest of the last 11
blocks instead, so dating one block early and the next one late earns no easing. If `gap >= 20 * T`, then
`halvings = min(64, 1 + floor((gap - 20 * T) / (10 * T)))` and `target = min(((target + 1) << halvings) - 1, easiest)`.
So a block 20 block times late needs half the work, and half again for every 10 block times more. It starts at 20
block times because a block's time may be up to 600 seconds (10 block times) ahead of the clock: nobody can claim
easing without a real wait of 10 block times. The block's difficulty is the work of the eased target, so the next
blocks adjust from there.

A block's difficulty is `work(target)` of the target it had to meet.

**Fork choice.** A node follows the valid chain with the most total work. A chain with the same work as the current one
doesn't replace it: the first one seen stays. A node never moves to a branch that would rewrite more than `maxReorg` (6 on
the testnet, 30 on the mainnet) of its own blocks, however much work it has: it keeps such a branch aside, logs it, and shows it in `GET /api/reorgs`.
Two sides of a network split longer than that need an operator to choose. The limit only applies once the node has
caught up: its newest block is less than a day old (`syncedAge`) and its chain has at least `minWork`, and the node
isn't marked "not caught up". A node is marked "not caught up" when it starts, and after 2 minutes with no other node
to talk to; the mark goes once every node it talks to has no more work than it (or 10 minutes after it found other
nodes again). So a new node that first meets a short fake chain, or a miner whose internet dropped while it kept
mining, still moves to the network's chain. A node that stays connected, like a shop's, always keeps the limit.
The other side of that: a node that just started, also after a restart, follows the chain with the most work, however far
back it splits, until it has caught up. Someone with more mining power than everyone else together could give such a node
a long branch of their own. Checkpoints stop that for every block up to the newest one. This
limit is a node rule, so it isn't part of the genesis id.

**Checkpoints.** A release may carry checkpoints for a network: a height and the id of the block the network has
there, with `minWork`, the chain's total work at the newest one. A node refuses a header at a checkpoint height with
another id, and never moves to a branch that forks below its newest checkpoint that it has, caught up or not. A chain
with less than `minWork` never counts as caught up. The mainnet's first is block 170, in release 1.0.1. 1.0.0
was made before the first block and has none; each later release adds one (`chain/checkpoint.js` proposes it from two nodes and refuses a release whose newest checkpoint
is more than two weeks of blocks old). The testnet's are in `rules.js` (`TESTNET_CHECKPOINTS`, heights 500 to 3,350).
Checkpoints are a node rule too: they aren't part of the genesis id, and a block is never valid because of one.

**Mining pause.** On the mainnet and the testnet (`pauseAlone`), a node's miner, and the work it hands to web miners,
stop while the node has no other node to talk to, so a cut-off miner doesn't build a branch of its own. The local and
test networks don't pause. When the chain changes, payments from blocks that left it go back to the queue if they're
still valid.

**Settled.** Not a rule of blocks, but what the wallet, the explorer and `GET /api/network` call settled: on the mainnet
100 blocks, the payment's own block counted. On the testnet, 7 (one more than `maxReorg`), and 30 for a large amount.
While few computers mine, someone could rent enough power to rewrite recent blocks; waiting 100 blocks makes that cost
far more. The number may come down in a later release, with the chain's own figures for changes of its tip.

## 8. Rewards, burn and reserve

For heights 1 and up, from the network's schedule `{ first, halving, tail, burn }`:

```
scheduled(height):
  if halving = 0: scheduled = first
  else:           era = floor((height - 1) / halving)
                  halved = first >> era   (0 once era >= 64)
                  scheduled = max(halved, tail)

reward(height) = floor(scheduled(height) * (100 - burn) / 100)     paid to the block's miner (section 6)
burned(height) = scheduled(height) - reward(height)                paid to no one
```

| | first | halving | tail | burn |
|---|---|---|---|---|
| Mainnet | 118.91171993 N (11,891,171,993 units) | 2,102,400 blocks (4 years of 60 s) | none | 25 (a quarter) |
| Testnet | 10 N | none | none | none |

On the mainnet the miner of a block in the first era is paid 89.18378994 N (8,918,378,994 units) and 29.72792999 N is
burned. Each era halves both. The schedule adds up to 500 million N: 375 million to miners, 125 million burned. There
is no tail, so once the halved amount reaches 0 units, blocks pay fees only.

**Reserve.** The mainnet sets aside 500,000,000 N at its first block for the one-way swap from $NOSTRA (2 $NOSTRA for
1 N). It is a number in the rules and part of the genesis id, nothing else: it has no address and no keys, and no rule
pays out of it in this release. The swap needs a later upgrade, at a set block height, that adds the rule which pays
out of it; every node would have to run that release.

**Supply.** At most 1 billion N: the 500 million of the schedule and the 500 million reserve. This limit isn't a
separate rule: it follows from the two. With the burn, fewer than 875 million can ever exist. `GET /api/supply` shows
what was mined, what was burned and the limit.

All fees go to the miner. No part of a fee is burned: the burn applies to the scheduled reward only.

## 9. Node rules (not consensus)

These keep a node fair and safe. Blocks don't check them, and nodes may differ.

- **Lowest fee:** `ceil(size × feePerKB / 1,000)` units. On the mainnet `feePerKB` is 100,000 units, so 0.001 N for
  each 1,000 bytes: 1,321,000 units (0.01321 N) for version 1, 1,125,800 for 2, 1,320,600 for 3, 1,515,800 for 4.
  On the testnet it is a tenth of that: 0.0001 N for each 1,000 bytes (132,100, 112,580, 132,060, 151,580). This is
  node policy: a miner may still put cheaper payments in its own blocks, and a later release can change it without
  changing the chain's rules.
- **Queue:** at most 1,000 waiting, 10 per sender, counters in order. Best fee per byte first; when full, a better fee
  per byte pushes out the cheapest last payment of another sender. No payments from an account while its key change
  waits, and no key change while its payments wait. A payment that arrives before the ones ahead of it is kept apart (10 for
  one sender, 200 in all, at most 10 minutes) and goes in when they arrive. Blocks are filled by bytes, up to 1 MB unless the miner chooses
  more with `--fill` (up to the network's biggest block).
- **Messages between nodes:** `type (1) || length (4) || body`.

  | Type | Name | Body |
  |---|---|---|
  | 1 | hello | genesis id 32, chain work 32, mark `NST` 3, level 1, random 4: always 72 bytes |
  | 2 | get headers | up to 64 ids |
  | 3 | headers | up to 500 |
  | 4 | get block | id |
  | 5 | block | at most the network's biggest block; empty means "I don't have it" |
  | 6 | payment | at most 15,158 |
  | 7 | tip | chain work 32 |
  | 8 | about | version 3, flags 1 (1: open to others, 2: mines), reward address 32 |
  | 9 | link offer | X25519 public key 32, ML-KEM-768 public key 1,184 |
  | 10 | link answer | X25519 public key 32, ML-KEM-768 ciphertext 1,088 |
  | 11 | sealed | one encrypted message, then a 16-byte tag |
  | 12 | identity | ML-DSA-65 node public key 1,952, signature 3,309. Only inside a sealed message |
  | 13 | get nodes | empty |
  | 14 | nodes | count 1, then up to 32 of: host length 1, host (at most 45), port 2 |

  The low six bits of the hello's level say which types a node knows: 2 means all fourteen, 1 means up to 8
  (0.3.4), and older versions send no mark. A node is never sent a type it doesn't know. The top bit (`0x80`) means
  "I don't set up protected links".
- **Protected links.** When both hellos say level 2 and neither has the top bit, the node that dialled sends a link
  offer and the other answers. Both work out the same two keys from the X25519 and the ML-KEM-768 (FIPS 203) secrets
  together, with HKDF-SHA-256 over everything said so far, so the link stays private unless both are broken. From then
  on every message, its type included, travels sealed with ChaCha20-Poly1305, one key for each direction and a count
  as the nonce; a message that was changed, repeated, left out or moved ends the link. Each node then proves its node
  key with an ML-DSA-65 signature over the link, and is treated as a node only after that proof checks. A node's name
  is `sha256("Nostra node v1\n" || its node public key)`. The keys for a link are made fresh and thrown away; the node
  key only signs. `--links prefer` (the default) uses a protected link with any node that can and a plain one
  otherwise, `--links require` takes protected links only, `--links off` none. `--peer host:port#<node name>` talks
  to that address only over a protected link, and only if it proves that name. Links are not a rule of blocks: a node
  with them and a node without agree on the same chain.
- **Finding nodes:** a node asks each node it dialled for addresses (type 13) and passes on only addresses it reached
  itself within the last 24 hours or is connected to now. It keeps 8 connections of its own choosing, knows at most
  1,000 addresses, takes at most 256 from one node in an hour, and keeps the newest 200 that worked in `peers.json` for
  14 days, so it finds the network again without the seeds. IPv4 only for now. `--only-peers` turns this off.
- **Catching up:** a node asks for headers first and downloads blocks only for a branch whose headers already show more
  work. While catching up it asks for up to 16 blocks ahead of the one it is checking; the answers must come back in
  the order asked. Where a branch leaves its chain is known before any work is checked, so a branch that splits
  further back than the node will ever follow is refused before any scrypt check. A node that shows the same one again
  gets a strike (remembered for a day), and the fifth strike bans it for a day. A plan to fetch headers holds at most
  2,000 of them. Blocks of a branch that hasn't won wait in memory up to 64 MB, oldest dropped first.
- **Bans and places:** a node that breaks a rule is disconnected and banned for a day (nodes on the same computer only
  disconnected). At most 64 incoming connections (`--places` changes it), 8 from one address on a public node (so several nodes
  behind one shared address still get in). One connection to each other node is enough: when a node dials one it
  found by itself and is already connected to it, it closes the extra one. Two nodes that were each told to dial the other
  (the seeds) keep both. Two that dial each other at the same moment may keep both, or drop both and try again ten
  minutes later; the fix for that comes with 1.0.2.
  Addresses given with `--reserve` (and the IP addresses given with `--peer`) always get in and are never pushed out.
  When every place is taken, a newcomer pushes out the incoming node that has gone longest without sending anything
  useful (a new header, block or payment; tip announcements don't count), if that is more than 60 seconds. When more
  than half the places are taken, incoming nodes that sent nothing useful for 15 minutes are dropped.
- **About:** a node sends `about` once, right after hello (inside the protected link when there is one), and only to a
  node whose hello has the mark and a level of 1 or more. The first `about` on a connection counts, later ones are
  ignored, and one of another size gets the sender dropped. Nothing in it is signed.
- **Node count (a node started with `--count-nodes`):** about every 10 minutes it asks each node that announced a
  reward address for one block, picked at random from its best chain at least `maxReorg` blocks under the tip (6 on the testnet, 30 on the mainnet), and compares
  the answer with its own copy. Each minute it adds a minute to every address whose node was connected at both ends
  of it, reports as much chain work as this node (3 blocks of slack) and passed its last check. One IPv4 address or
  IPv6 /56 counts for one reward address at a time, the first that connected. An address gets a line after 10
  counted minutes, at most 10,000 lines. The file `nodes.json` holds, for each address, first seen, last seen,
  seconds, longest run, version and when it reached 72 hours. No IP address or port is written or shown. With
  `--count-from <time>` no time before that moment counts and no address gets a line before it.
- **Payments from nodes:** at most 20 a second from one node (a burst of 200 is allowed), the rest ignored. A payment
  whose signatures fail is remembered by the hash of all its bytes, so a repeat costs no new check (the memory is
  cleared when the chain changes). A node that sends 5 payments with bad signatures is banned for a day.
- **API:** request bodies at most 64 KB; per visitor and minute: 60 payments or key changes, 120 work requests, 20 work
  answers, 120 searches, 60 signed-payment reads, 60 reads of the node count, 60 of the miners' list. The faucet
  (testnet only): one gift a day for each address, three a day for each visitor, and 20 faucet requests a minute.
  The faucet runs only on a node started with `--faucet`; the team runs none on the mainnet.
- **Disk:** `chain/check.js` warns when the disk that holds the chain has less than 5 GB free.

## 10. Checks of the signature code

`chain/test/acvp.test.js` runs NIST's ACVP signature-verification cases (usnistgov/ACVP-Server, pinned commit) for
ML-DSA-65 (30 cases) and SLH-DSA-SHA2-128s (28 cases), valid and invalid, and the code gives NIST's answer for each.
`chain/test/link.test.js` checks ML-KEM-768, used by the protected links, against another implementation: a key from
a fixed seed, a ciphertext sealed to it and its secret, all made with OpenSSL 3.6.2 (`chain/test/vectors/`), and the
secret for the same ciphertext with one bit changed.

## 11. Not in version 1

RandomX mining, the swap rule that pays out of the reserve (a later upgrade at a set height), seed node keys shipped
in the rules, smart contracts and bridges.
