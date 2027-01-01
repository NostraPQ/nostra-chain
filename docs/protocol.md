# Nostra protocol (version 1, release 1.2.8)

The consensus rules of the Nostra chain, as built in `chain/`. Every node must follow these exactly; a node that
follows different rules is on a different chain. Where this text and the code disagree, the code (`chain/rules.js`,
`payment.js`, `block.js`, `chain.js`, `difficulty.js`, `bridge.js`, `randomx.js`) is what runs, and this text must be fixed.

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
mainnet's rules and its own first block. It ended after the mainnet's start.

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

**Bridge items.** From release 1.1.0, on a network whose rules have a bridge (the mainnet, from block 7,369), a
block's list can also hold forms 5 and 6, the bridge rule's release batches and controls. They are not payments: they
have no sender, counter or fee. Section 8 describes them.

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
   byte (a bridge item by its count of locks or its action, section 8), fill the body exactly;
3. the payments hash matches;
4. every payment passes the checks that need no chain;
5. its parent is known and valid, and its height is the parent's plus one;
6. its time is at least one second after the median time of the last 11 blocks (the parent and up to 10 before it).
   On a network with `maxBehind` (the mainnet: 600 s), it is also at least the newest of those 11 times less
   `maxBehind`. So a miner with most of the power can't walk the chain's clock far behind real time;
7. its time is at most 180 seconds ahead of the node's clock (600 before release 1.1.0). A block that fails only this is not
   invalid: it is tried again later, so nodes with either limit end up on the same chain;
8. its work hash, read as a 256-bit number, is at or below the target for its height (section 7): below the RandomX switch
   `scrypt(password = header, salt = header, N = 4096, r = 8, p = 1, length 32)`, from it RandomX (below);
9. applied to its parent's state in order, every payment follows the state rules (section 6).

A block that fails 4, 6, 8 or 9 is remembered as broken, and so is every block built on it.

### RandomX (from release 1.1.0)

From block 17,180 on the mainnet and block 16,100 on the testnet (`from` in the rules' `randomx`), a block's work hash is RandomX of its 117-byte header with
a key, instead of scrypt: the reference RandomX, version 1.2.1 (BSD-3-Clause). The header doesn't change. Blocks below stay
scrypt, and every node keeps checking them that way.

- **Key.** The key for block h is the 32-byte id of the block at height k(h) on the same branch: k(h) = 0 while h is at most
  2,112, else `floor((h - 65) / 2048) * 2048`. It changes every 2,048 blocks (about 34 hours) and is fixed 64 blocks before it is
  used, so no miner picks it.
- **Hash.** The 32-byte RandomX hash, read as a 256-bit big-endian number, must be at or below the target. Nodes check it in
  light mode (256 MiB a key); miners use fast mode (2,080 MiB) where the memory allows. Both give the same hash.
- **Difficulty.** At `from` it starts again: the first RandomX block's target is that of `startWork` tries (1,200,000 on the
  mainnet, 12,000 on the testnet), and the steady target (section 7) counts only blocks from `from` on, the missing ones as on time at that start. It
  may fall below the start, to the network's easiest. The emergency easing works as before.
- A node of an older release checks a RandomX block with scrypt, refuses it, and stays at the block before `from`.
- The release carries the RandomX code as a small native addon for each system (`chain/native`, built from its source there).

## 5. State

Each account (by address) has:

- `balance`: spendable units;
- `counter` (nonce): the number of payments and key changes it has made;
- `keys`: every key pair it has used, oldest first. Empty until its first payment or key change.
  `generation` is `keys.length - 1`, or 0 when empty.

Accounts that were never touched have balance 0, counter 0 and no keys.

The reserve (section 8) is not an account. It has no address and no keys, so no payment can move it.

## 6. Applying a block

From the bridge's first height (section 8), a block first pays the bridge batches whose wait is over. Then, for each payment
in order, against the state as left by the payments before it (a bridge item in the list follows the bridge rule instead):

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
block times because a block's time could be up to 600 seconds (10 block times) ahead of the clock (180 from 1.1.0): nobody
can claim easing without a real wait of 10 block times (17 from 1.1.0). The block's difficulty is the work of the eased target, so the next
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
with less than `minWork` never counts as caught up. The mainnet's first is block 170, in release 1.0.1, and its newest block 25,640, in 1.2.8 (block 5,820 from 1.2.0). 1.0.0
was made before the first block and has none (`chain/checkpoint.js` proposes a new one from two nodes and refuses a release whose newest checkpoint
is more than two weeks of blocks old). The testnet's are in `rules.js` (`TESTNET_CHECKPOINTS`, heights 500 to 3,350).
Checkpoints are a node rule too: they aren't part of the genesis id, and a block is never valid because of one.

**Mining pause.** On the mainnet and the testnet (`pauseAlone`), a node's miner, and the work it hands to web miners,
stop while the node has no other node to talk to, so a cut-off miner doesn't build a branch of its own. From 1.1.0 they
also wait while the node loads the chain after a start, until it has caught up with the nodes it found, or at most
10 minutes after it found them. The local and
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

**Reserve.** The mainnet sets aside 500,000,000 N at its first block for the bridge's way in from $NOSTRA (2 $NOSTRA for
1 N). It is a number in the rules and part of the genesis id: it has no address and no keys, so no payment can move it.
From release 1.1.0 the bridge rule below issues from it, on the mainnet from block 7,369 (release 1.2.0). Nothing else does.

**Supply.** At most 1 billion N: the 500 million of the schedule and the 500 million reserve. This limit isn't a
separate rule: it follows from the two. With the burn, fewer than 875 million can ever exist. `GET /api/supply` shows
what was mined, what was burned, the limit, and the reserve: what the bridge issued from it, what waits and what is left.

All fees go to the miner. No part of a fee is burned: the burn applies to the scheduled reward only.

### The bridge rule (from release 1.1.0)

The rule by which the bridge issues NOSTRA on the mainnet: a holder locks $NOSTRA in the bridge's vault on Robinhood
Chain, and the bridge issues 1 N for every 2 $NOSTRA to the address the lock names. A network has it only if its rules
carry a `bridge` section: 8 signers, each with an ML-DSA-65 key and an SLH-DSA key, the source (Robinhood Chain's id,
4663, and the vault's address), and `from`, the first height where it applies. On the mainnet `from` is block
7,369 (from release 1.2.0; 1.1.0 had block 17,180 and vault v1's address). Below it, a block that holds a bridge item is
invalid, and nodes don't take or pass on one. A node on an older release refuses the first block that holds one.

**A paused start (from release 1.2.0).** A `bridge` section may also set `startPaused` and `firstLock`. With
`startPaused` the rule starts paused at `from`: no release batch is taken until a resume is in a block. `next` and
`credited` start at `firstLock`, so locks paid another way before the rule are never paid again. The first control of a
bridge that started paused can only be a resume, and its `voidFrom` may be `firstLock` or any higher lock: `next` and
`credited` become `voidFrom`, so releases start at that vault lock. After it, pauses and resumes work as below. On the
mainnet the bridge started paused (a resume signed by 6 opened it in block 7,393, 19 Dec 2026), `firstLock` is 2, and the vault is vault v2, `0x3f44b762c7aabcfbc766149102e111d9b61ca1fb`.

Two forms can stand in a block's list beside the payments. Numbers are big-endian, amounts in units:

```
release batch = 5 || first 8 || epoch 4 || count 2 || signers 1 || count × (to 32 || amount 8) || 6 × (ML-DSA signature 3,309 || SLH-DSA signature 7,856)
control       = 6 || action 1 (1 pause, 2 resume) || sequence 4 || voidFrom 8 || signers 1 || k × (ML-DSA signature || SLH-DSA signature)
```

`signers` has bit i (value 2^i) set for signer i of the rules' list, and the signatures follow in increasing signer order. `epoch` is the number of
controls (pauses and resumes) the chain had when the batch was signed. A release batch is 67,006 bytes plus 40 for each lock. A pause carries k = 2 pairs (22,345 bytes), a resume k = 6 (67,005 bytes). They carry no
fee and pay none. Every signature covers its label, the network and the signer set:

```
setId   = sha256("Nostra bridge signers v1\n" || 6 || 2 || 6 || 8 (a byte each) || for each signer: ML-DSA key 1,952 || SLH-DSA key 32)
domain  = network name || "\n" || genesis id (32 bytes) || setId 32 || source chain id 8 || vault 20
release = "Nostra bridge release v2\n" || domain || epoch 4 || first 8 || count 2 || count × (to 32 || amount 8)
control = "Nostra bridge control v1\n" || domain || action 1 || sequence 4 || voidFrom 8
```

An item's id is the sha256 of its message, so the same batch signed by other signers has the same id.

Each node keeps the bridge's state, and undoes it with a block like the rest: `next`, the next lock to release;
`credited`, the first lock not paid yet; the batches that wait; what was paid (`claimed`), what waits (`pending`) and
what resumes gave back (`voided`); whether it is paused; the number of controls so far; and what was released in each
of the last 1,440 blocks.

**At the start of every block** from `from` on, before anything in it: unless the bridge is paused, every waiting batch
from a block 30 or more blocks lower is paid, oldest first. Each lock's address gets its amount.

A **release batch** in block h is valid only if:

1. h is at least `from`;
2. the bridge isn't paused, counting controls earlier in the same block;
3. its `epoch` is the number of controls so far: after a pause and a resume, no batch signed before them is taken;
4. `first` is `next`: locks are released in order;
5. its count is 1 to 256, and it is at most the 4th batch in the block;
6. every amount is 50 to 500,000 N (100 to 1,000,000 $NOSTRA, the vault's smallest and largest lock), and no address starts with 12 zero bytes;
7. with it, what was released in blocks h − 1,439 to h is at most 50,000,000 N;
8. the reserve has enough left: 500 million less what was paid and what waits;
9. exactly 6 signer bits are set, all below 8, and both signatures of each of those signers verify over the release message.

The signatures are checked last, so a bad batch costs a node almost nothing. Then `next` moves past its locks, and
the batch waits its 30 blocks.

A **control** is valid only if h is at least `from`, its sequence is the number of controls so far, and its signatures
verify. A pause needs exactly 2 signers, `voidFrom` 0 and a bridge that isn't paused: waiting batches then stay
unpaid. A resume needs exactly 6 signers, a paused bridge, and a `voidFrom` from `credited` to `next` (the opening resume of a
paused start: `firstLock` or higher, see above). Every waiting
lock from `voidFrom` on is voided: its N goes back to the reserve, and `next` becomes `voidFrom`, so those locks can be
released again, in a batch signed in the new epoch. Every batch the resume keeps waits its 30 blocks again from the
resume's block, so a resume never makes anything pay sooner. A resume with `voidFrom` equal to `next` voids nothing.

So the bridge issues only for locks that 6 of the 8 signers signed, each at most once (a paid lock can't be voided), at most
50 million N released in any 1,440 blocks, and never more than it has. The rule can't see Robinhood Chain: if
6 sign a wrong batch, any 2 can pause it during its 30-block wait, and after every resume they have the whole wait again.
`GET /api/bridge` shows the settings and where the rule stands, `GET /api/bridge/releases` every batch
with each lock paid, waiting or voided, and `GET /api/supply` the reserve's numbers. Nodes put valid bridge items first
in the blocks they make.

## 9. Node rules (not consensus)

These keep a node fair and protect it. Blocks don't check them, and nodes may differ.

- **Miner tag (from 1.2.0):** the release's miner sets bits 40 to 55 of the nonce to `0x4e12`, so the share of blocks
  mined with a release can be counted. Any nonce is valid; an older miner matches by chance once in 65,536 blocks.

- **Lowest fee:** `ceil(size × feePerKB / 1,000)` units. On the mainnet `feePerKB` is 100,000 units, so 0.001 N for
  each 1,000 bytes: 1,321,000 units (0.01321 N) for version 1, 1,125,800 for 2, 1,320,600 for 3, 1,515,800 for 4.
  On the testnet it is a tenth of that: 0.0001 N for each 1,000 bytes (132,100, 112,580, 132,060, 151,580). This is
  node policy: a miner may still put cheaper payments in its own blocks, and a later release can change it without
  changing the chain's rules.
- **Queue:** at most 1,000 waiting, 10 per sender, counters in order. Best fee per byte first; when full, a payment pushes out the cheapest last payment of another sender only if it pays
  at least the lowest fee per byte more (from 1.2.8; before, any better fee per byte did). No payments from an account while its key change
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
  | 5 | block | at most the network's biggest block; empty means "I don't have it", which from 1.2.4 ends the download without a ban |
  | 6 | payment | at most 15,158; from 1.1.0 at most 99,576, so a bridge item fits |
  | 7 | tip | chain work 32 |
  | 8 | about | version 3, flags 1 (1: open to others, 2: mines), reward address 32 |
  | 9 | link offer | X25519 public key 32, ML-KEM-768 public key 1,184 |
  | 10 | link answer | X25519 public key 32, ML-KEM-768 ciphertext 1,088 |
  | 11 | sealed | one encrypted message, then a 16-byte tag |
  | 12 | identity | ML-DSA-65 node public key 1,952, signature 3,309. Only inside a sealed message |
  | 13 | get nodes | empty |
  | 14 | nodes | count 1, then up to 32 of: host length 1, host (at most 45), port 2 |

  The low six bits of the hello's level say which types a node knows: 3 (1.1.0) and 2 mean all fourteen, 1 means up to 8
  (0.3.4), and older versions send no mark. A node is never sent a type it doesn't know. The top bit (`0x80`) means
  "I don't set up protected links". From level 3, the bit `0x40` means "I dialled this connection once, to try an address
  from my book". It is cleared before two hellos are compared: their last 8 bytes name the node. A node of level 3 also
  takes the bridge rule's items (section 8) in a payment message; an older node is never sent one.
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
  1,000 addresses, takes at most 256 from one node in an hour (from 1.2.8 counted over all connections from one place), and keeps the newest 200 that worked in `peers.json` for
  14 days, so it finds the network again without the seeds. IPv4 only for now. `--only-peers` turns this off.
- **Catching up:** a node asks for headers first and downloads blocks only for a branch whose headers already show more
  work. While catching up it asks for up to 16 blocks ahead of the one it is checking; the answers must come back in
  the order asked. Where a branch leaves its chain is known before any work is checked, so a branch that splits
  further back than the node will ever follow is refused before any work check. A node that shows the same one again
  gets a strike (remembered for a day), and the fifth strike bans it for a day. A plan to fetch headers holds at most
  2,000 of them. Blocks of a branch that hasn't won wait in memory up to 64 MB, oldest dropped first.
- **Bans and places:** a node that breaks a rule is disconnected and banned for a day (nodes on the same computer only
  disconnected). At most 64 incoming connections (`--places` changes it), 8 from one address on a public node (so several nodes
  behind one shared address still get in; from 1.2.2, 32 from this computer itself, where Tor hands over every onion visitor). From 1.2.3 a
  public node takes at most 20 new connections a minute from one address (120 from this computer), and sends a new node at most
  256 KB of waiting payments at once, the rest after 20 s (from 1.2.8 in steps of 20 s, one block's worth each). Over protected links, two connections are the same node only if both
  proved the same node key; a plain connection that only names another node never closes one that is already there. From
  1.2.4 a new onion visitor can push out one that isn't settled when their 32 places are full: picked at random among
  the newest half of those past the usual rules (unfinished after 15 s, or nothing useful for a minute); at most half the
  places are kept for settled visitors (a proven node key, 10 minutes here). Onion visitors can't name addresses to dial. One connection to each other node is enough: when a node dials one it
  found by itself and is already connected to it, it closes the extra one. Two nodes that were each told to dial the other
  (the seeds) keep both. When each node dialled the other, from 1.1.0 both work out the same answer from the
  `0x40` bits: the connection tried from a book closes if the other node was told to dial, and if both tried their books at
  about the same moment, the one dialled by the node with the higher hello (its last 8 bytes) closes. One always stays.
  A hello that ends with this node's own last 8 bytes closes its connection. It may be this node itself, or someone
  repeating its greeting: nothing proves those bytes. So from 1.1.0 the address only waits 10 minutes before the next
  dial, and a node never drops it for good.
  Addresses given with `--reserve` (and the IP addresses given with `--peer`) always get in and are never pushed out.
  When every place is taken, a newcomer pushes out the incoming node that has gone longest without sending anything
  useful (a new header, block or payment; tip announcements don't count), if that is more than 60 seconds. When more
  than half the places are taken, incoming nodes that sent nothing useful for 15 minutes are dropped.
- **About:** a node sends `about` once, right after hello (inside the protected link when there is one), and only to a
  node whose hello has the mark and a level of 1 or more. The first `about` on a connection counts, later ones are
  ignored, and one of another size gets the sender dropped. Nothing in it is signed.
- **Node count (a node started with `--count-nodes`):** about every 10 minutes it asks each node that announced a
  reward address for one block (from 1.2.5 three at once), picked at random from its best chain at least `maxReorg` blocks under the tip (6 on the testnet, 30 on the mainnet), and compares
  the answer with its own copy. From 1.2.5 the answers must come within 5 seconds, plus one for each 100 KB asked for, 20 at most. Until
  then the counting node answers no block request from the checked node or its home, and sends nobody the blocks it asks for. Each minute it adds a minute to every address whose node was connected at both ends
  of it, reports as much chain work as this node (3 blocks of slack) and passed its last check. One IPv4 address or
  IPv6 /56 counts for one reward address at a time, the first that connected; from 1.2.4 all onion visitors together
  count as one. An address gets a line after 10
  counted minutes, at most 10,000 lines. The file `nodes.json` holds, for each address, first seen, last seen,
  seconds, longest run, version and when it reached 72 hours. No IP address or port is written or shown. With
  `--count-from <time>` no time before that moment counts and no address gets a line before it.
- **Payments from nodes:** at most 20 a second from one node (a burst of 200 is allowed), the rest ignored. A payment
  whose signatures fail is remembered by the hash of all its bytes, so a repeat costs no new check (the memory is
  cleared when the chain changes). Up to 1.2.4 a node that sent 5 payments with bad signatures
  was banned for a day. From 1.2.5 this depends on the payment and on the node's chain. A payment that carries its own keys has no excuse: a
  bad signature on it bans at once. Nobody is banned for one that names only the
  address, which an honest node on another block can pass on: a node that isn't ahead of this one is let go after 20 in an hour, and its home waits 10 minutes; a node
  on another tip gets 20 failed checks in 10 minutes, and past that its payments are dropped unchecked; an onion visitor at exactly
  this node's work is let go after 5. From 1.1.0, a node that
  sends a bridge item no honest node would send (bad signatures, an amount outside the limits) is banned for a day at once;
  one that is only too early or too late is ignored.
- **API:** request bodies at most 256 KB (from 1.1.0, so a bridge item fits); per visitor and minute: 60 payments, key changes or bridge items, 120 work requests, 20 work
  answers, 120 searches, 60 signed-payment reads, 60 reads of the node count, 60 of the miners' list, 60 of the bridge's releases (from 1.1.0). The faucet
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

Seed node keys shipped in the rules, and smart contracts. RandomX mining (section 4) and the swap rule that pays out of
the reserve (section 8) came with release 1.1.0, both from block 17,180; release 1.2.0 moved the swap rule to block 7,369, paused at the start.
