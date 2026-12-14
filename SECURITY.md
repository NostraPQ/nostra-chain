# Security

Please report a security problem privately, never in a public issue:
https://github.com/NostraPQ/nostra-chain/security/advisories/new (a GitHub account is needed).

## Bug bounty

Rewards are paid in N on the Nostra mainnet, from a pool of 1,000,000 N in all.

| Severity | Up to | For example |
|---|---|---|
| Critical | 500,000 N | Moving coins you don't own, making coins outside the rules, or getting past the two-signature rule |
| High | 100,000 N | Splitting the network, stopping most nodes, or rewriting settled blocks far more cheaply than the rules allow |
| Medium | 25,000 N | Crashing nodes from outside, or making the wallet show or sign something it shouldn't |
| Low | 5,000 N | A smaller fault that puts no coins at risk |

- **Paid from the team miners.** The pool is paid from what the team's miners earn on the mainnet, so a large reward
  can be paid in parts as they earn it.
- **The first valid report wins.** If two people find the same bug, the first valid report gets the reward.
- **Nothing already known.** No reward for a bug we already know about, or one that is already public.
- **Private, never public.** A bug shown in public first, in an issue, a post or a group, gets no reward.
- **Test on your own.** Use the testnet or a node of your own, never other people's coins or nodes, and keep the bug
  private until a fix is out.

## What to send

- What you found, and the steps that show it.
- The version, from `nostra version`.
- Your reward address: a mainnet address, starting 0x, from your own wallet.

We reply to every report. We never ask for your 24 words or your keys.

Everything that could be a security flaw goes in privately, also a small one: a bug that was shown in public first gets
no reward. A normal issue is for typos, the docs and build problems. If you're not sure, report it privately.

## What is protected, and what isn't yet

This part describes the mainnet release, 1.0.0. Where the testnet code (0.3.4) differs, it says so.

Nobody outside the team has checked the chain's code yet. The consensus rules and the link protocol are written out
in `docs/protocol.md` to make a review easy.

Protected:

- Every payment needs two valid signatures: ML-DSA-65 (FIPS 204) and SLH-DSA-SHA2-128s (FIPS 205). Both are checked
  against NIST's ACVP test values in `chain/test/acvp.test.js`.
- Both signatures cover the network name and its genesis id, so nothing signed on one network works on another.
  Payments carry an expiry: by default about a day of blocks, after which they can't go into any block.
- **Links between nodes are encrypted from 1.0.0 (mainnet).** Two nodes agree on keys with X25519 and ML-KEM-768 at
  once, so a link stays private unless both are broken. Every message is then encrypted and can't be changed on the
  way (ChaCha20-Poly1305), and each node proves with an ML-DSA-65 signature that it holds its node key. The 0.3.4
  testnet links are not encrypted.
- A node that has caught up never rewrites more than 30 of its own blocks on the mainnet (6 on the testnet), so a
  private miner can't reverse a payment with more confirmations than that. The wallet counts a mainnet payment as
  final after 100 blocks. The limit holds for a node that has caught up: a node that just started, also after a restart,
  follows the chain with the most work until it has caught up.
- A new node finds the network through three starter nodes on separate servers (one on the testnet). Every release
  after the first adds a checkpoint and a lowest amount of work, so a new node can't be held on a made-up chain. The
  testnet has these already.
- Limits on peers, message sizes, payments from peers and API requests, and bans for nodes that break the rules.
- Blocks are written with checksums, so a node killed mid-write starts again from its last whole block.

Not protected yet:

- Release 1.0.0 has no checkpoint for the mainnet, because it was made before the first block. Until the first release that adds
  one, a node that has just started, or was cut off from every other node, follows the chain with the most work until
  it has caught up.
- A protected link checks the other node's key only when you give it, with `--peer host:port#<node key>`. Without it,
  someone between two nodes who sets up a link with each of them can read what passes, though they can't change a
  payment or block without breaking its signatures or work.
- By default (`--links prefer`) a node talks plainly with a node that can't set up a protected link, such as an older
  version. `--links require` talks over protected links only.
- The lowest fee is a node rule, not yet a block rule.
- Two public nodes that dial each other at the same moment can both drop their connection, and try again ten minutes
  later. Until then they reach each other through other nodes. The fix comes with 1.0.1.
