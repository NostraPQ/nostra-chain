# Security

Please report a security problem privately, never in a public issue:
https://github.com/NostraPQ/nostra-chain/security/advisories/new (a GitHub account is needed).

## Bug bounty

Find a flaw in Nostra and report it privately. Rewards are paid in $NOSTRA from the team's reward pool. A critical bug
earns up to 500,000 $NOSTRA. The same terms are on https://nostra.sh/bounty.

| Severity | Reward | For example |
|---|---|---|
| Critical | Up to 500,000 $NOSTRA | Lets someone move coins they don't own, make coins outside the rules, or get past the two-signature rule |
| High | Up to 100,000 $NOSTRA | Lets someone split the network, stop most nodes, or rewrite settled blocks far more cheaply than the rules allow |
| Medium | Up to 25,000 $NOSTRA | Crashes nodes from outside, or makes the wallet show or sign something it shouldn't |
| Low | 10,000 $NOSTRA | A smaller fault that puts no coins at risk |

The amount is decided per report: how much the flaw puts at risk, and how clear the steps are. The team's decision is final.

- **From the reward pool.** Rewards are paid in $NOSTRA on Robinhood Chain. They come from the 5,000,000 $NOSTRA the
  team set aside for rewards, bounties and prizes, held in its two [public wallets](https://nostra.sh/coin). 1,000,000 of
  it is kept for this bounty.
- **The first valid report wins.** If two people find the same bug, the first valid report gets the reward. One bug earns
  one reward, here or in [Season 1](https://nostra.sh/season).
- **What counts as a bug.** A wrong result, a crash, or anything that puts coins, keys, payments or nodes at risk. Tips about
  wording, help texts or design are welcome, but earn no reward. This applies to reports from 21 December 2026, 12 noon,
  New York time.
- **Nothing already known.** No reward for a bug we already know about, or one that is already public.
- **Private, never public.** A bug shown in public first, in an issue, a post or a group, gets no reward.
- **Test on your own.** Use the testnet or a node of your own, never other people's coins or nodes.
- **Take only what shows the bug.** Don't move, keep or spend coins that aren't yours, and don't look at other people's data.
- **Keep it private until it's fixed.** Tell nobody else about the bug before a fix is out.

## What to send

- What you found, and the steps that show it.
- The version, from `nostra version`.
- Your reward address: an address on Robinhood Chain, from your own wallet. The $NOSTRA is paid there.

We reply to every report. We never ask for your 24 words or your keys.

Everything that could be a security flaw goes in privately, also a small one: a bug that was shown in public first gets
no reward. A normal issue is for typos, the docs and build problems. If you're not sure, report it privately.

## What is protected, and what isn't yet

This part describes the mainnet releases, 1.0.0, 1.0.1, 1.1.0, 1.2.0, 1.2.1, 1.2.2, 1.2.3, 1.2.4, 1.2.5, 1.2.6 and 1.2.8.
The testnet has needed the same code (1.1.0-rc1 or later) since its block 16,100.

Nobody outside the team has checked the chain's code yet. The consensus rules and the link protocol are written out
in `docs/protocol.md` to make a review easy.

Protected:

- Every payment needs two valid signatures: ML-DSA-65 (FIPS 204) and SLH-DSA-SHA2-128s (FIPS 205). Both are checked
  against NIST's ACVP test values in `chain/test/acvp.test.js`.
- Both signatures cover the network name and its genesis id, so nothing signed on one network works on another.
  Payments carry an expiry: by default about a day of blocks, after which they can't go into any block.
- **Links between nodes are encrypted from 1.0.0 (mainnet).** Two nodes agree on keys with X25519 and ML-KEM-768 at
  once, so a link stays private unless both are broken. Every message is then encrypted and can't be changed on the
  way (ChaCha20-Poly1305), and each node proves with an ML-DSA-65 signature that it holds its node key. A link
  to a testnet node from before 1.0.0 is not encrypted.
- A node that has caught up never rewrites more than 30 of its own blocks on the mainnet (6 on the testnet), so a
  private miner can't reverse a payment with more confirmations than that. The wallet counts a mainnet payment as
  final after 100 blocks. The limit holds for a node that has caught up: a node that just started, also after a restart,
  follows the chain with the most work until it has caught up.
- A new node finds the network through three starter nodes on separate servers (one on the testnet). Releases
  after the first carry a checkpoint (the newest is block 25,640, from 1.2.8 on; block 5,820 from 1.2.0) and a lowest amount of work,
  so a made-up chain must carry the real blocks up to the checkpoint, which makes holding a new node on one hard. A new node whose
  every connection an attacker controls can still be misled about the blocks after it. The testnet has these too.
- Limits on peers, message sizes, payments from peers and API requests, and bans for nodes that break the rules.
- From 1.1.0, a web page can't make a node on the same computer take a payment, a key change or mined work: a POST that a
  browser sends must say it is JSON, which a page can only do after the node said yes to it. Behind a web server,
  `--trust-proxy` makes the API's limits count each visitor; without it, `X-Forwarded-For` is ignored. From 1.2.3, without
  `--trust-proxy` the API answers only Host names of this computer and the `--site`'s, so a page can't read it by DNS rebinding.
- From 1.1.0, the terminal wallet checks what a node on another computer tells it before it signs: the block height against
  the clock, and the next counter against a payment the account signed. `nostra tx` shows what the signed payment says.
  From 1.2.3, after a key change that payment must be signed with this wallet's own keys of some generation (the node's
  word about the account's keys no longer counts), and it no longer forgets a payment it sent because of such a proof.
  From 1.2.4 the height bound starts at the newest checkpoint instead of the network's start, and the wallet and the live
  screen take every control character out of what a node says, so a node can't write to the terminal or its clipboard.
- From 1.2.4 a public node treats every connection from its own computer as an onion visitor (Tor hands them all over
  there): they share 32 places and push each other out when one sent nothing useful for a minute, can't name addresses
  for the node to dial, are never sent local addresses, and count as one home in the node count. A RandomX cache for a
  key other than the one the next block needs is built at most every 10 s, and never pushes that one out.
- From 1.2.4 a node that just started, or was cut off, counts as caught up again only once a node it was told to dial
  (a seed, --peer) is connected and has no more work: one node that connects to it can't end that. A node that is
  behind passes on no payments from other nodes (a payment valid only under keys an account has since changed got it
  banned by its peers). Losing branches keep at least maxReorg + 2 full blocks in memory, so a reorganisation the
  rules allow always fits. The terminal wallet also checks the key generation the node names against the counter proof.
  A payment signed with keys its account changed in the last 10 blocks is refused without a strike, a bad signature counts
  against a node only when it claims this node's tip, and strikes count for an hour. Before its greeting a connection may
  send only a greeting. The API's signature and work routes share one budget across all visitors, charged only right
  before a check.
- From 1.2.4 the terminal wallet keeps a payment it signed on its list until its last block is past by the node's height
  and by this computer's clock when it uses a node on another computer: such a node's word that a payment is in a block
  doesn't count. Paying the same address the same amount again asks first (scripts: `--repeat`). It can't know more than
  that: for certainty use your own node.
- From 1.2.5 the terminal wallet checks the node's network in every command that asks one, `balance` and `history` too, pays a
  link that names a network only on that network, signs nothing through a node that is catching up, and refuses every
  option, value or word a command doesn't use, instead of leaving it out. A damaged list of sent payments stops `send`, and
  a payment whose answer got lost isn't paid a second time unasked. Which wallet files were checked with their password is kept in
  the user's home folder, no longer beside the file, where whoever hands over the file could have put it.
- From 1.2.5 a node on another block at this node's height whose payments fail here is let go after 20 in an
  hour and waits 10 minutes, and is not banned. An onion visitor
  is let go after 5. (A payment that carries its own keys and has a bad signature still bans at once.)
- Veil mode (`--proxy socks5h://...`, from 1.1.0) reaches other nodes only through a SOCKS5 proxy such as Tor, so they don't
  see this computer's address. The proxy looks the names up, the node never dials another node directly, and it refuses
  `--public` with it. From 1.2.2, with no `--peer`, it uses the seeds' onion addresses and tries only onion addresses.
  It doesn't hide the reward address or the blocks it mines, and a wallet that uses a node on another
  computer connects to that node directly.
- From 1.1.0, the bridge rule (from 1.2.0: from block 7,369) issues NOSTRA on the mainnet only in batches signed by 6 of its 8 signers,
  each with both ML-DSA-65 and SLH-DSA, in lock order and never twice, at most 50,000,000 N released in any 1,440 blocks, and
  only after a 30-block wait that any 2 signers can stop with a pause. After a resume no batch signed before it can come
  back, and what it keeps waits 30 blocks again. It started paused, and a resume
  signed by 6 opened it in block 7,393 (19 Dec 2026).
- `nostra update` (from 1.2.1) installs only an archive whose SHA-256 is the one in nostra.sh's `SHA256SUMS-mainnet`,
  only a version newer than the running one, and changes nothing on any mismatch. It trusts nostra.sh as the installer
  does. On Windows it installs nothing.
- Blocks are written with checksums, so a node killed mid-write starts again from its last whole block.

Not protected yet:

- The mainnet's newest checkpoint is block 25,640, in 1.2.8 (1.2.0 has block 5,820, 1.1.0 block 5,550, 1.0.1 block 170). For blocks after it, and for every block on a node that runs 1.0.0,
  a node that has just started, or was cut off from every other node, follows the chain with the most work until it
  has caught up.
- A protected link checks the other node's key only when you give it, with `--peer host:port#<node key>`. Without it,
  someone between two nodes who sets up a link with each of them can read what passes, though they can't change a
  payment or block without breaking its signatures or work.
- By default (`--links prefer`) a node talks plainly with a node that can't set up a protected link, such as an older
  version. `--links require` talks over protected links only.
- The lowest fee is a node rule, not yet a block rule.
- From 1.1.0 a node runs native code: the RandomX addon in `chain/native`, built from RandomX 1.2.1's source and
  `nostra_randomx.cpp`, both in this repository, with their sums in the release text. A fault in it could stop a node.
- The bridge rule can't see Robinhood Chain. If 6 of its 8 signers sign a wrong batch, it pays it, up to the daily limit,
  unless 2 signers pause it during its 30-block wait.
