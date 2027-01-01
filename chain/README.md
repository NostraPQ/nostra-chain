# Nostra's blockchain

A proof-of-work blockchain where every payment needs two post-quantum signatures, ML-DSA-65 and SLH-DSA-SHA2-128s. They're built on different maths, and a payment with only one is refused.

Version 1.2.8 runs the mainnet, `nostra-mainnet-1`, where N are real coins. `--network testnet` runs the testnet, where testnet N are for trying it out. Nobody outside the team has checked the code yet.

## Mine

On a Mac or Linux, install it with one line. It checks for Node.js 22 or later, downloads the release, checks its SHA-256 and puts it in `~/nostra`:

```bash
curl -fsSL https://nostra.sh/install.sh | sh
```

A bare Linux system may have no curl. On Debian or Ubuntu, add it first: `sudo apt install curl ca-certificates`.

On Windows, in PowerShell (no admin rights needed):

```powershell
irm https://nostra.sh/install.ps1 | iex
```

If you had the testnet installed, your wallet and your testnet chain stay. Then open a new terminal, make a wallet and start mining:

```bash
nostra wallet new
```

```bash
nostra mine
```

`nostra mine` mines to your wallet. `nostra mine 0x…` mines to any address. It joins the mainnet through its seed nodes (`seed1.nostra.sh:4200`, `seed2.nostra.sh:4200`, `seed3.nostra.sh:4200`), mines with all cores but one, and shows the live screen. Ctrl+C stops it, and the next start continues from where it stopped. If it stops because of an error, it starts again by itself after 10 seconds.

| Command | What it does |
|---|---|
| `nostra mine [0x…]` | Mines to the address, or to your wallet. Any option below can follow, like `--threads 4` |
| `nostra node` | Runs a full node that helps the network, without mining. Add `--public` so other nodes can connect |
| `nostra wallet new` | Makes a wallet. Also `list`, `overview`, `balance`, `receive`, `send`, `history`, `restore` and `export-backup` (see below) |
| `nostra tx <id>` | Shows one payment and checks both of its signatures on this computer |
| `nostra watch` | The live screen of a node that's already running |
| `nostra version` | The installed version |
| `nostra help [command]` | Every command and option, or from 1.2.5 one command's own: `nostra help watch`, `nostra help wallet send` |
| `nostra update` | From 1.2.1: updates to the newest release, checked against nostra.sh's `SHA256SUMS-mainnet`. `--check` only says whether there is one. On Windows it changes nothing and prints the installer's line |

The chain is kept in `~/nostra/data` and the wallet in `~/nostra/wallet.json`, so an update never touches them. Wallets with a name of their own are kept in a `wallets` folder next to it. Running the install line again updates it, and from 1.2.1 so does `nostra update`.

## The wallet

The wallet is a file locked with your password. The keys inside never leave this computer, and the only secret it ever shows is your 24 backup words, when you ask for them. It is the same file and the same 24 words as the Nostra wallet app, so a wallet made here opens there, and the other way round.

| Command | What it does |
|---|---|
| `nostra wallet new` | Makes a wallet: a password of at least 16 characters, then it offers to show the 24 words to write down |
| `nostra wallet create --name savings` | Makes another wallet, with a name. The first wallet is called `main` |
| `nostra wallet list` | Every wallet on this computer, with its address. Needs no node and no password |
| `nostra wallet use savings` | Makes `savings` the default wallet. For one command, add `--wallet savings` (or `-w savings`) |
| `nostra wallet overview` | One table of every wallet: balance, what can be spent now, and what is on its way in or out |
| `nostra wallet address` | Your address |
| `nostra wallet receive [amount]` | Your address with a QR code. With an amount, the code holds a payment link (`nostra:0x…?network=mainnet&amount=1.5`; the network from 1.2.5) |
| `nostra wallet balance` | The balance, what can be spent now, payments waiting and blocks mined |
| `nostra wallet send <address> <amount>` | Shows the payment, the fee, the total and what's left, and sends only after you say yes. Then it watches until the payment is in a block. The address can be a payment link: put it in quotes, since a terminal cuts it at the `&`. On Windows quotes may not help: write the address and the amount as two words. A link that names a network is paid only on that network (from 1.2.5). `transfer` is the same |
| `nostra wallet resend <id>` | Sends the same signed payment again, for one the network lost. It can only go in once |
| `nostra wallet history` | Payments in and out, newest first, each with the start of its id. `--all` for every one the node lists |
| `nostra wallet tx <id>` | One payment: its status, block and confirmations, who paid whom, the fee, and both signatures checked on this computer. The first characters of the id are enough. `nostra tx <id>` is the same |
| `nostra wallet restore` | Brings a wallet back from its 24 words. Any case, and the first four letters of each word, are fine. `--name` gives it a name |
| `nostra wallet export-backup [file]` | Saves a copy of the locked wallet file, after checking the password opens it |
| `nostra wallet export-backup --words` | Shows the 24 words, on a screen of its own that's cleared afterwards |
| `nostra wallet change-keys` | New keys for the same address. They come from the same 24 words, so the file doesn't change |

Every key the wallet will ever use comes from the 24 words, so they bring back the address, its N and every key change. Anyone with them can spend your N: write them on paper, and type them only into your own Nostra wallet.

**Two signatures.** Every payment is signed on this computer with ML-DSA-65 and SLH-DSA-SHA2-128s, two post-quantum signatures, and a node takes it only if both are valid. `tx` checks both again from the signed payment itself, so you don't have to take a node's word for it.

**Several wallets.** The first wallet stays where it always was and is called `main`. Each other wallet is one locked file in the `wallets` folder next to it, named after the wallet. Every command works on the default wallet unless `--wallet <name>` names another. `--file <path>` still takes a wallet file anywhere.

**Sending.** In a terminal, `send` shows where the payment goes, the amount, the fee, the total and what's left, and asks. After a yes it signs, sends, and shows a live line until the payment is in a block, then the block and a link to that network's explorer. Ctrl+C only stops the watching: the payment is already with the node. `--no-wait` skips the watching.

**Scripts.** `--json` gives the answer as JSON, from 1.2.5 on every command (`new`, `restore`, `export-backup` and `change-keys` too; `--words` has none). From 1.2.5 a command stops with exit code 1 at an option, a value or a word it doesn't use, where it was ignored before, and `balance`, `overview` and `history` have `"synced": false` while the node is still catching up. From 1.2.8 `pendingIn` is `null` when the node did not say what is coming in, `"pendingInComplete": false` stands beside it when there may be more, and `overview` names wallet files it can not read under `unreadable`. Amounts are text like `"2.5"`, in N. `send --yes` sends without asking (from 1.2.4, through a node on another computer, paying the same address the same amount again within about three days also needs `--repeat`) and returns the payment's id at once, or with `--wait` once it's in a block. With `--json`, a problem is one line of JSON on the error output, like `{"error":"…"}`, and the exit code is 1. From 1.2.4 `tx --json` has `verdict`: `valid`, `invalid`, `keys-from-node` (both signatures are valid with keys the node gave after a key change, which aren't checked against the address) or `not-checked`; `tx` exits with 1 for `invalid` or when the node's answer differs from the signed payment, and with 2 for `keys-from-node` or `not-checked` (the node gave no keys). The password can come from `NOSTRA_PASSWORD` and the 24 words for `restore` from `NOSTRA_WORDS`, or, from 1.2.5, both from a pipe, one line for each question.

```bash
nostra wallet overview --json
```

```bash
nostra wallet send 0x… 2.5 --wallet savings --yes --wait --json
```

**When something is wrong** it says so in plain words and sends nothing: no node answers, the password is wrong, there isn't enough N (with how much is short), the address isn't a Nostra address, or the node is on another network. One exception: if the node's answer gets lost after the payment left, it says that the payment may have been sent, and how to send the same one again. From 1.2.5 it also signs nothing through a node that is still catching up.

**The list of sent payments.** Next to a wallet file stands `<wallet file>.sent.json`: the payments this wallet signed, so `resend` can send one again and `send` can warn before a second one. A wallet you open under two names (through a link, or as a copy) has a list for each name, so always use the same one. It holds no secret. Keep it: when it can't be read, `send` stops and says so (from 1.2.5) instead of starting a new one. A payment whose answer never came is marked there: from 1.2.5, starting the same payment again says that the first one arrived, and `--repeat` pays a second time. A file that ends in `.lock` stands there only while the list is written.

**Checked files.** Before an address is shown to be paid to, a wallet file is opened once with its password, which proves that the address is its own. From 1.2.5 the list of checked files is in your home folder (`.nostra/checked-wallets`), not beside the wallet, so it can't come along with a file somebody gives you. It holds no secret. Files checked before 1.2.5 are asked about once more; without a password a script gets the address as before, with a warning and `"checked": false` in `--json`.

A wallet file from before 0.3.1 still works for everything except the 24 words, which it doesn't have. On the mainnet it also can't change keys or use changed keys: key changes are kept for each network, and one wallet file serves both.

## Run a node

A node that doesn't mine still helps the network grow: it keeps a full copy of the chain, checks every block and payment, and passes them on. It needs no wallet:

```bash
nostra node --public
```

`--public` lets nodes on other computers connect to yours. Open port 4200 (TCP) in your router (4300 for the testnet) or firewall so they can reach it. Without `--public`, your node only connects out. The live screen shows peers, height, whether it's synced, the blocks it has passed on, and uptime. The API stays on this computer either way.

Two nodes that both support it set up a protected link: they agree on keys with post-quantum cryptography (X25519 and ML-KEM-768 together), every message between them is then encrypted, and each node proves its own key. `--links require` only takes such links, `--links off` turns them off, and `--links prefer` (the default) uses one with every node that can and talks plainly with the rest. The key that proves this node is kept in `node-key.json`, next to the blocks. It is a secret of this computer, it isn't part of the wallet, and it needs no backup: without the file the node makes a new one, and others see it as a new node.

A public node takes up to 64 nodes connecting in. `--places 200` raises that, and `--places 16` lowers it.

### A reward address for your node

```bash
nostra node --reward 0x<your address>
```

`--reward` makes your node tell the nodes it connects to which address its owner chose for node rewards. It works with `nostra mine` too, and with or without `--public`. On the testnet, the seed node counts how long each announced address has had a node up: the node must be connected, caught up with the chain, and able to hand over any block it is asked for. The time is a total, so a restart doesn't lose it. One home network counts for one address at a time, and from 1.2.4 so do all nodes that come in through Tor together: nobody can tell them apart.

Anyone can see the address and its time, on the explorer and at `GET /api/nodes` of the seed node. Where your node is can't be seen there: the count keeps no IP address. Leave `--reward` out and your node announces nothing. Nodes older than 0.3.4 can't announce an address. On the mainnet the chain pays for blocks and for nothing else: a node that doesn't mine gets no reward from the chain, and `--reward` only announces an address.

A new node catches up fast: it asks for 16 blocks ahead of the one it is checking. Releases also carry checkpoints. For the testnet these are the ids of the blocks at heights 500, 1,000, 1,500, 2,000, 2,300, 3,110 and 3,350. The mainnet's newest is block 25,640, in 1.2.8 (block 5,820 from 1.2.0). A node refuses any chain that has other blocks there, and never leaves a checkpoint block it has, however much work another chain shows. So nobody can rewrite the chain up to the newest checkpoint, also not for a node that is new or was cut off.

Without the installer, from this folder, the same is `node start.js --mine <address>` and `node wallet.js new`.

## Try it on your own computer: three nodes, two wallets, one payment

This uses the `local` practice network, which aims for a block every 5 seconds and never talks to other computers. Run every command from the `chain` folder.

**1. Make two wallets.** Each one asks for a password of at least 16 characters.

```bash
node wallet.js new --file ana.json --network local
```

```bash
node wallet.js new --file ben.json --network local
```

**2. Start three nodes,** each in its own terminal window. The first one mines, and Ana gets the rewards.

```bash
node start.js --network local --port 4301 --api 4311 --mine $(node wallet.js address --file ana.json)
```

```bash
node start.js --network local --port 4302 --api 4312 --peer 4301
```

```bash
node start.js --network local --port 4303 --api 4313 --peer 4302
```

**3. Wait for 20 blocks.** A mining reward can be spent after 20 blocks, which takes less than a minute at first. Check Ana's balance in a fourth window:

```bash
node wallet.js balance --file ana.json --api 4311 --network local
```

**4. Pay Ben** through the third node. The payment travels to the node that mines. The wallet shows the payment and asks, then watches until it is in a block.

```bash
node wallet.js send $(node wallet.js address --file ben.json) 2.5 --file ana.json --api 4313 --network local
```

**5. Check Ben's balance** after the next block:

```bash
node wallet.js balance --file ben.json --api 4312 --network local
```

**6. Look at the payment.** `history` lists Ana's payments, each with the start of its id. `tx` shows one in full and checks both signatures:

```bash
node wallet.js history --file ana.json --api 4311 --network local
```

```bash
node wallet.js tx <the id> --file ana.json --api 4312 --network local
```

**7. Change Ana's keys.** Her address and N stay the same, and the old keys stop working once the change is in a block. The new keys come from the same 24 words, so the wallet file doesn't change.

```bash
node wallet.js change-keys --file ana.json --api 4311 --network local
```

Press Ctrl+C in each window to stop. Blocks are saved in `data/local-<port>`, so a node continues where it stopped. To start over, stop every node and delete `data/`.

## The live mining screen

A node started with `--mine` in a terminal draws a live screen: the Nostra mark, hashrate with a graph of the last 30
minutes, height, peers, difficulty, whether it is synced or its mining is paused, this miner's odds (from 1.1.0: the average time to a block, the chance
in the next 24 hours and N a day, at its speed and today's difficulty, with `odds.js`, and its closest try and
near-misses since 00:00 UTC, which stay on this computer), payments waiting, N earned and spendable, the next reward to unlock, a
block being mined, the newest blocks sliding into the chain, and a log with the time of every block and event. Ctrl+C
stops the node. With `--plain`, under systemd, or piped into a file, it prints plain log lines instead.

Blocks are marked **★ this node** when this node mined them, and **same address** when another node mining to the same
address did. The panel counts both. (This node's own count starts again when the node restarts.)

`watch.js` shows the same screen for a node that's already running, such as a service or one in another window. It
only reads the node's API, so you can start and stop it at any time (Ctrl+C) without touching the node. Piped into a
file, or with `--plain`, it prints one plain line for each block and event.

```bash
node watch.js                 # the node whose API is on port 4210 (4310 for the testnet)
node watch.js --api 4311      # another port
```

`--address 0x…` shows the N that address mined, for a node older than 0.2.0-rc.2, which doesn't say which
address it mines to. `--frame 80` prints one screen, 80 columns wide, and stops. Colour follows the terminal
(`NO_COLOR=1` turns it off).

## Watch a node, and checkpoints

`check.js` asks a node's API whether all is well, and prints what isn't:

```bash
node check.js                                  # the mainnet node on this computer
node check.js --network testnet                # another network's node on this computer
node check.js --url https://example.org/api    # a node somewhere else
```

It looks for: fewer peers than `--peers` (default 1), no block for `--late` minutes (default 30), the chain changing by `--depth` blocks or more (default 2), a branch with more work the node refuses to follow, a node that hasn't caught up, no answer, or a node on the wrong network. `--compare <url>` also checks that another node agrees on an old block. `--folder <path>` also checks the disk has `--disk` GB free (default 5). `--state <file>` remembers the last run, so each chain change and each refused branch is reported once; a problem that lasts is printed each time. It ends with exit code 1 if something is wrong, so a timer or alarm service can run it and pass the lines on. It changes nothing on the node.

To push a problem to a phone: set `NOSTRA_ALARM_URL` to a push service's address in the environment, so the topic is in no command and no log, and give the node a `--name`. With `--state`, a problem that lasts is pushed again every 60 minutes; `--again 30` makes that every 30. `--push-test` sends one test push and stops.

`checkpoint.js` proposes the next checkpoint for `rules.js`: a block well under the tip, read from two nodes that must agree on it. It changes nothing; the lines it prints go into `rules.js` by hand, and then every test runs again.

```bash
node checkpoint.js --url https://example.org/api --second http://127.0.0.1:4210/api
```

`--back 100` says how many blocks under the lower tip (at least 30); `--height 5000` names one height instead. Before a release, the other way round checks that the checkpoints already in `rules.js` are still recent enough:

```bash
node checkpoint.js --check --url http://127.0.0.1:4210/api
```

## Run a faucet

On the testnet, a faucet gives free testnet N to anyone who asks. It runs only on a node started with `--faucet` and a wallet of its own: the team runs one on the testnet, not on the mainnet. It has its own wallet, filled by mining. The node asks for the wallet's password when it starts.

```bash
node wallet.js new --file faucet.json --network testnet
```

```bash
node start.js --network testnet --faucet faucet.json --mine $(node wallet.js address --file faucet.json)
```

The mining can also happen on another computer, as long as the rewards go to the faucet's address. Each request gives 2 N. An address can ask once a day, and a visitor three times. IP addresses are never saved: they're scrambled with a random key, kept in memory for about a day, and forgotten when the node stops. The limit for each address survives a restart: the node reads from the chain which addresses had a gift in the last day.

Behind a web server, such as Caddy, start the node with `--trust-proxy`: the faucet and the API's limits then count each visitor by the address the web server writes in `X-Forwarded-For`. Without `--trust-proxy` that header is ignored, every request counts as this computer's, and everyone shares the same three requests a day. From 1.2.3, without `--trust-proxy` the API answers only requests whose Host is `localhost`, `127.0.0.1`, `[::1]` or the `--site`'s name (others get 421), so a website can't read it by pointing its own name at `127.0.0.1`. Caddy passes the visitor's Host on: behind Caddy, `--trust-proxy` is needed.

## Options

| Command | Option | What it does | Normally |
|---|---|---|---|
| `start.js` | `--network` | `mainnet` and `testnet` aim for a block every 60 seconds. `local` aims for 5, starts faster and is only for this computer | `mainnet` |
| | `--port` | Where other nodes connect | 4200 (testnet 4300) |
| | `--api` | Where the API answers | 4210 (testnet 4310) |
| | `--peer` | Another node: a port on this computer, or an address like `node.example.org:4200`. A node key can follow it, after `#`, to only talk to that node over a protected link, and only if it proves the key: `node.example.org:4200#<64 characters>`. A node shows its own as `nodeKey` in `GET /api/status`. Can be used more than once | the network's seed nodes |
| | `--public` | Lets nodes on other computers connect | off |
| | `--proxy` | Veil mode (through Tor): reaches other nodes only through a SOCKS5 proxy, like `socks5h://127.0.0.1:9050`. Names are looked up by the proxy. From 1.2.2, with no `--peer`, it starts from the seeds' onion addresses and tries only onion addresses. Not with `--public` | off |
| | `--links` | Protected links between nodes: `prefer` uses one with every node that can and a plain link otherwise, `require` takes protected links only, `off` none | `prefer` |
| | `--only-peers` | Talks only to the nodes given with `--peer` (or the seeds), and doesn't look for more | off |
| | `--reserve` | The IP address of a known node: it always gets a place and is never pushed out. Can be used more than once. Nodes given with `--peer` by IP address get one too | none |
| | `--places` | How many nodes may connect in at once, when `--public` is on | 64 |
| | `--reward` | An address this node announces for node rewards. Other nodes see it | none |
| | `--count-nodes` | Keeps the node count, as the testnet's seed node does: `nodes.json` next to the blocks, and `GET /api/nodes` | off |
| | `--count-from` | With `--count-nodes`: time before this moment doesn't count, and no address is listed before it. Written like `2027-01-01T00:00:00Z` | none |
| | `--mine` | Mines, and sends the rewards to this address | off |
| | `--threads` | How many threads mine | All cores but one |
| | `--light` | From 1.2.5: mines RandomX with a table of 256 MB instead of 2 GB, about a sixth of the speed. The miner takes the small one by itself on a computer with less than 4 GB, or (Linux) with less than about 2.8 GB left, counting what the system can still give and the memory limits of its service or container. For the big one under a limit: 4 GB, with about 3 GB really free. It looks once, at the first RandomX block after a start | off |
| | `--fill` | How many MB of each block this node's miner fills with payments, up to the network's 4 MB block size. Not a rule of blocks: other nodes take blocks up to 4 MB either way | 1 |
| | `--faucet` | A wallet file whose N are given away | off |
| | `--site` | A website that may read the API, like `https://nostra.sh` | none |
| | `--trust-proxy` | The API is behind a web server on this computer that writes each visitor's address in `X-Forwarded-For`, as Caddy does, or nginx with `proxy_set_header X-Forwarded-For $remote_addr`. The limits then count each visitor. Without it the header is ignored | off |
| | `--plain` | Log lines instead of the live screen when mining in a terminal | off |
| | `--folder` | Where blocks are saved | `data/<network>-<port>` |
| `wallet.js` | `--wallet`, `-w` | Which wallet, by its name | the default wallet |
| | `--file` | A wallet file by its path, instead of a name. It's encrypted with your password | `wallet.json` |
| | `--api` | Which node to use: a port on this computer, an https address, or `public` | 4210, the node on this computer. `public` is the testnet's public API, for `--network testnet` only |
| | `--network` | Must be the same as the node's | `mainnet` |
| | `--fee` | The fee, in N | The lowest for the payment's size |
| | `--yes` | `send`: don't ask first | off |
| | `--name` | `new`, `create`, `restore`: the new wallet's name | `main` |
| | `--all` | `history`: every payment the node lists | the newest 20 |
| | `--words` | `export-backup`: shows the 24 words | off |
| | `--again` | `send`: sends though an older payment may still go in. It covers `--repeat` too | off |
| | `--repeat` | `send`: pays the same address the same amount again, on purpose. Asked for when the wallet uses a node on another computer (from 1.2.4). The warning about an older payment that got lost stays on | off |
| | `--wait`, `--no-wait` | `send`: watch until the payment is in a block, or don't | watches in a terminal |
| | `--json` | The answer as JSON | off |

These are all of them: from 1.2.5 the programs, their help texts and their checks read them from one table, `options.js`. For scripts, the wallet also reads the password from `NOSTRA_PASSWORD`. `NOSTRA_DATA` changes the folder that holds the chain, `NOSTRA_WALLET` the main wallet's file and `NOSTRA_WALLETS` the folder for wallets with a name (the `nostra` command sets the first two inside `~/nostra`).

If a node can't start, it says why in plain words: a Node.js older than 22, a port that's already in use, or an address that isn't right. Without an answer from the seed nodes it starts all the same, says so, and keeps trying. It exits with 1 when it couldn't start and 2 when it stopped because of an error, so a service manager knows when to start it again.

## API

Amounts and difficulty are strings. Amounts are in the smallest unit: 1 N is 100,000,000. Times are seconds since 1970. Errors look like `{ "error": "..." }`. From 1.2.5 a payment that waits its turn outside the queue also has `"held": true`: it goes in by itself, so don't make a new one. `HEAD` is answered like `GET`, without the body, and words after an address that takes none (`/api/status/height`) get 404 instead of being ignored. Web pages can read it only from `localhost`, or from the website set with `--site`. A request that a web page sends (it has an `Origin` or `Sec-Fetch-Site` header) to `POST /api/payments`, `/api/keys`, `/api/bridge` or `/api/work` must be `application/json`, or it gets 415. `POST /api/faucet` wants `application/json` from everyone.

| Request | Answer |
|---|---|
| `GET /api/status` | `{ network, genesis, height, tip, difficulty, peers, peerVersions, links, known, nodeKey, sync, synced, miningPaused, loading, waiting, refusedTries, relayed, public, veil, minFee, feePerKB, tagged, features, mining, uptime }` and, from 1.2.5, `catchingUp`: true while the node loads the chain, or when a header it checked itself proves more blocks. `synced` also turns false on another node's word alone; that can't start `catchingUp`, only keep it on for up to 10 minutes after a start. `tagged` (from 1.2.0) is `{ last, count }`: of the newest `last` blocks (360 at most), how many a 1.2.0 miner made. `sync` is `{ work, best, height, exact, pace }`: this node's chain work and the most any peer reports, for the sync bar, and from 1.2.2 the network's height and the blocks a minute this node adds, for "block X of about Y, about N min left". Nodes don't announce heights, so `height` is the newest checked header's height plus one block for every 60 s since its time; `exact` is true once that header is under 10 block times old. `peerVersions` (from 1.2.2) counts the connected nodes by the version each one announced, never with an address. `links` is `{ mode, protected, plain }`: how many of its connections are protected. `known` is how many addresses of other nodes it remembers, and `nodeKey` is the name of its node key. `relayed` is `{ in, out }`: blocks downloaded from peers and sent to peers since the start. `public` says whether other computers may connect, and `veil` whether this node reaches other nodes only through a proxy (Veil mode). On the mainnet and the testnet, `miningPaused` is true while the node has no other node, or still loads the chain (then `loading` is true too), whether or not it mines. `mining` is `{ address, hashrate, average, history, threads, mode, reward, best, blocks, thisNode, earned, spendable, nextUnlock }` when the node mines, else `null`. `mode` (from 1.1.0) is how it mines: `scrypt`, `RandomX, fast` or `RandomX, light`. `reward` is what the next block pays its miner, and `best` (from 1.1.0) is `{ day, closest, nearMisses }`: since 00:00 UTC, the closest try in percent of a block (`null` before the first) and the tries worth at least 0.1% of a block: `blocks` counts every block paying the address, `thisNode` the ones this node mined since it started, and `history` is the hashrate for each of the last 30 minutes. Blocks in `/api/blocks` this node mined have `thisNode: true`. `minFee` is the lowest fee for a payment with keys. `features` is `{ keyChange, keysOnce }` |
| `GET /api/blocks?before=<height>&limit=20` | Newest first: `[{ height, id, time, miner, payments, size, difficulty, reward, took, tag }]`, where `payments` is a count (with the bridge's items, from 1.1.0) and `took` is the seconds since the block before. The list in `/api/blocks/:heightOrId` has payments only. `tag` (from 1.2.0) is `true` when a 1.2.0 miner made the block (see docs/protocol.md, section 9), else left out |
| `GET /api/blocks/:heightOrId` | The same, where `payments` is the list, plus `{ previous, paymentsHash, number }` |
| `GET /api/payments/:id` | `{ id, kind, from, to, amount, fee, nonce, generation, height, time, confirmations }`. `kind` is `payment` or `keyChange`. `generation` is the key generation that signed it, once it's in a block. `height` and `time` are `null` while it waits |
| `GET /api/payments?page=1&limit=20` | `{ total, waiting, payments }`, newest first. `payments` are those in blocks, and `total` counts only them. `waiting` is a list of its own, for payments that wait for a block: page 1 gives the newest `limit` of them, later pages none. How many wait in all is `waiting` in `GET /api/status` |
| `GET /api/signed/:id` | `{ payment: "<hex>" }`, exactly as it was signed, so anyone can check both signatures. Short forms also get `keys: { lattice, hash }`, the public keys that signed them |
| `GET /api/accounts?page=1&limit=20` | `{ total, holders, accounts: [{ address, balance, payments, mined }] }`, biggest balance first. `total` counts every address with an account, `holders` (from 1.2.8) only those that hold something |
| `GET /api/accounts/:address` | `{ address, balance, spendable, nonce, nextNonce, keysStored, generation, keyChangeWaiting, refusedTries, lastSent, payments, count, sent, mined, balances }`. `lastSent` (from 1.1.0) is the newest payment or key change this address sent that is in a block, in the same form as `payments`, also when it is older than the 50 there, or `null`. `sent` is every amount this address has paid out in blocks, added up, fees not counted. `payments` holds the newest 50, waiting ones first. `refusedTries` is the number of payments from this address that this node refused because they didn't have two valid signatures (see "Refused tries"). Once `keysStored` is true, sign the short form |
| `GET /api/stats` | Mining power, block time, miners and totals for the explorer |
| `GET /api/charts/day` | Points for the explorer's charts. Also `week` and `all`, and from 1.2.3 `?span=week`. Another span gets 400 (404 before 1.2.5) |
| `GET /api/search?q=` | Blocks, payments and addresses that match |
| `POST /api/payments` | Send `{ "payment": "<hex>" }`. Answers `{ id }` |
| `POST /api/keys` | Send `{ "change": "<hex>" }`, a signed key change. Answers `{ id, generation }` |
| `GET /api/network` | `{ name, id, prefix, blockTime, mining, reward, fees, signatures, unit, blockSize, settled, features, version }`, written for people. `settled` is `{ usual, large }`: the confirmations after which an app may call a payment settled. On the testnet that is 7, and 30 for a large amount. On mainnet's rules it is 100 for every amount. A network that burns part of its block reward also has `burn`, and one with a reserve has `reserve` |
| `GET /api/supply` | `{ height, mined, burned, waiting, circulating, reserve, total }`. `mined` is every reward paid to a miner so far. `burned` is the part of the block rewards that was paid to nobody: it's in none of the other numbers. `waiting` is rewards and fees too new to spend, and `circulating` is the rest of `mined`, plus what the bridge paid out: every balance added up. `reserve` is `{ set, claimed, left }`, and with the bridge rule (the mainnet, from 1.1.0) `{ set, claimed, pending, left, voided }`: what holders were paid, what waits its 30 blocks, what is left, and what resumes gave back. `total` is everything that exists now: `mined` plus the reserve. A network whose rewards end also has `limit`: the whole reward schedule plus the reserve, the most that could ever exist. On the testnet `burned` is `0` and there's no `limit` |
| `GET /api/bridge` | On a network with the bridge rule (the mainnet, from 1.1.0), else 404. `{ height, active, from, closeHeight, setId, signers, threshold, pause, resume, source, startPaused, firstLock, wait, next, credited, paused, controls, window, reserve, pending }`. `active` says whether the next block may hold bridge items. `startPaused` and `firstLock` (from 1.2.0): whether the rule started paused, and the first lock it may release. `signers` is the sha256 of each signer's two public keys. `next` is the next lock to release and `credited` the first one not paid. `window` is `{ blocks, limit, used }`: the most that may be released in any 1,440 blocks in a row, and how much the newest ones used. `pending` lists the batches that wait their 30 blocks |
| `GET /api/bridge/releases?from=<lock>&limit=100` | `{ credited, next, paused, batches, controls }`: every release batch in the chain from that lock on, with its height, signers and entries, each `paid`, `pending` or `voided`, and every pause and resume. `?limit=` counts batches (100 normally, 1,000 at most). A bridge payout raises the address's balance but doesn't show in its `payments`: it is listed here |
| `POST /api/bridge` | Send `{ "item": "<hex>" }`, a signed release batch, pause or resume. Answers `{ id }`. Refused before the rule's first block |
| `GET /api/reorgs` | For the alarm (`check.js`): `{ since, limit, checkpoint, now, tipSince, tip, reorgs, refused }`. `reorgs` is every branch change this node made since it started, newest last, 50 at most: `{ time, depth, from, left, tip, height }`. `refused` is branches with more work it did not follow, because they would rewrite more blocks than `limit` or a checkpoint: `{ first, time, depth, from, tip, height, ahead, checkpoint }`. `limit` holds once the node has caught up, and `tipSince` is when it got its newest block |
| `GET /api/miners?from=<time>&to=<time>` | Blocks found by each address between two times, in seconds since 1970, for a leaderboard: `from` counts, `to` doesn't, at most 35 days apart. `{ from, to, blocks, total, miners }`. Each of `miners` is `{ address, blocks, earned, first, last }`: `earned` is rewards and fees of those blocks, `first` and `last` are the times of its first and last block in the range. It goes by the time written in each block of the best chain. Most blocks first; with the same number, the address that reached it first. `blocks` and `total` count every block and address in the range, also when `?limit=` cuts the list (200 rows normally, 1,000 at most) |
| `GET /api/nodes` | Only on a node started with `--count-nodes` (404 otherwise). `{ updated, needed, from, online, others, total, qualified, nodes }`. `from` is the moment the count starts or started, in seconds since 1970, or `null` when the node was started without `--count-from`. Each of `nodes` is `{ address, version, firstSeen, lastSeen, seconds, hours, longest, online, qualified, qualifiedAt }`: a reward address a node announced, the seconds it counted (`hours` is the same, rounded down to one decimal), its longest run in seconds, and when it reached `needed` seconds. Those that reached it come first, in the order they reached it, then the rest by time counted. `others` is the number of connected nodes that announced no address. An address gets its line, and counts in `online` and `total`, once its node has been up for 10 minutes without a break. `?limit=` gives up to 1,000 rows (200 normally). No IP address is kept or shown |
| `GET /api/work?miner=<address>` | `{ header, target, algorithm }`, hex, so a web page can mine one block. Change only the last 8 bytes of the header. `algorithm` is `scrypt`, or from the RandomX switch (1.1.0) `randomx`, with the `key` to hash with |
| `POST /api/work` | Send `{ "header": "<hex>" }`. Answers `{ height, id }`. The node adds the payments itself |
| `POST /api/faucet` | Send `{ "address": "0x..." }` as `application/json`. Answers `{ id, amount }` |

A visitor can ask for work 120 times a minute, and send it 20 times. Mining hashes the header with `scrypt` (N=4096, r=8, p=1), using the header as both password and salt, and from the RandomX switch with RandomX and the `key` (docs/protocol.md, section 4). The result must be at or below the target.

To make a payment in a web page, use `signPayment` in `payment.js` with the account's `nextNonce`, and add `from: <address>` once `keysStored` is true. For a key change, use `signKeyChange`. Neither needs Node features.

## Block rewards

On the testnet a block pays its miner 10 N, always. Nothing is burned and there's no limit.

The rules for mainnet are in `rules.js` (`MAINNET_REWARD`), and they're different:

- **The schedule.** It starts at 118.91171993 coins a block and halves every 2,102,400 blocks, about 4 years.
  There's no tail reward: after the last halving the schedule gives nothing, and a block pays its fees.
- **The burn.** 25% of each block's scheduled amount is burned. It's paid to no address, so it never exists. The
  miner is paid the other 75%: 89.18378994 coins a block at the start. The miner's part is rounded down to a whole
  unit, and the rest is the burn.
- **Fees.** Every fee goes to the miner, whole. No part of a fee is burned.
- **The limit.** 1 billion coins: 500 million set aside as the reserve, and 500 million in the mining schedule.
  Because of the burn, miners are paid about 375 million of the schedule and about 125 million is burned. So the
  limit is never reached.
- **Nodes.** The chain pays for blocks, and for nothing else. A node that doesn't mine gets no reward from the
  chain. `--reward` changes none of this: it only announces an address.

The burn is part of the first block, like every other rule. A network with another burn is another chain.
`GET /api/supply` shows what was mined and what was burned so far.

## Refused tries

A node counts the payments it refused with "This payment doesn't have two valid signatures.", for each sending
address. `GET /api/accounts/:address` shows the number as `refusedTries`, and `GET /api/status` shows the total.

- Only a payment that reached the signature check is counted: its counter was the next one, its keys were the
  address's own, and the address held enough for it. So the number is the tries to spend an address's coins
  without its keys. A payment for more than the address holds stops earlier and isn't counted.
- It counts tries, not people. The same bytes are counted once while the node remembers them (the newest
  10,000, until it stops).
- Only tries that reach this node are counted. A try made on another node is refused there and not passed on.
- The count is in `refused.json`, next to the blocks: at most 1,000 addresses, each with its number of tries and
  the times of the first and the last one. No IP address is kept. The file appears with the first try.

## Payments and key changes

Each starts with a version byte that sets its form and size. Every form has both signatures, and nodes refuse it unless both are valid. The signed message starts with a label and the network's name, so nothing signed for the testnet works anywhere else.

| Version | What | Size |
|---|---|---|
| 1 | A payment that carries both public keys. An account's first payment must be this one: it stores the keys on the chain | 13,210 bytes |
| 2 | A payment that names the address instead. The node checks it against the keys the chain keeps | 11,258 bytes |
| 3 | A key change: new keys for the same address, signed by both current keys | 13,206 bytes |
| 4 | A key change that carries the first keys, for an account that never paid | 15,158 bytes |

The lowest fee a node takes is priced by size: on the testnet 0.0001 N for each 1,000 bytes, rounded up. On mainnet's rules it is 0.001 N for each 1,000 bytes, so a usual payment costs 0.0113 N and a first one, with its keys, 0.0132 N. This is each node's own policy, not a rule of blocks: a node won't pass on or mine a cheaper payment. `GET /api/status` gives the network's `minFee` and `feePerKB`. When blocks are full, the best fee per byte goes first. Every fee goes to the miner.

From the block that holds a key change, anything signed by the old keys is refused. Each key change says which key generation it replaces, and it uses the same counter as payments, so it can't be sent twice. A node takes no other payment from an account while its key change waits.

## Files

| File | What's in it |
|---|---|
| `rules.js` | The numbers every node must agree on |
| `bridge.js`, `bridge-deps.js` | The bridge rule |
| `randomx.js`, `native/` | RandomX, built from RandomX 1.2.1, for blocks from the switch on |
| `scrypt.js` | scrypt in JavaScript, for browsers. Blocks below the switch use it |
| `payment.js`, `address.js` | Payments, key changes, their two signatures, and addresses |
| `block.js`, `difficulty.js` | Blocks and mining difficulty |
| `chain.js` | Balances, the keys each account uses, and which chain wins |
| `store.js` | Saving to disk |
| `queue.js` | Payments waiting for a block |
| `miner.js`, `miner-thread.js` | Mining |
| `peers.js` | Nodes talking to each other |
| `nodes.js`, `tries.js` | The seed node's count of nodes, and the count of refused tries |
| `faucet.js`, `faucet-thread.js` | Free testnet N |
| `link.js` | Protected links between nodes: the key exchange, sealing and the node key |
| `checkpoint.js`, `check.js` | Proposes a release's checkpoint from two nodes; the disk alarm |
| `work.js` | Mining from a web page |
| `limits.js` | How often a visitor can ask, without saving who they are |
| `api.js`, `node.js`, `start.js`, `start-node.js`, `wallet.js`, `wallet-file.js`, `wallet-store.js`, `screen.js`, `watch.js`, `style.js` | The API, the node, the commands and the live screen |
| `options.js` | Every command and option of the command line: what is read, what is refused and what the help says |
| `update.js` | `nostra update` |
| `socks.js` | Veil mode's proxy |
| `believable.js` | The highest block the terminal wallet believes from a node on another computer |
| `refused.js`, `bytes.js`, `cli.js`, `measure.js` | The error for a broken rule, bytes, the help texts, and the time a full block takes |
| `vendor/` | ML-KEM, for the protected links |
| `stats.js` | Numbers for the explorer: charts, search, account and miner lists |
| `phrase.js`, `words.js`, `vault.js`, `backup.js`, `qr.js` | The 24 backup words, the locked wallet file, the encrypted key backup that wallet files from before 0.3.1 use, and the QR code, the same as the wallet app's |

Run the tests with `npm test` in the top folder: 604 tests, about 30 minutes. They use ports 4300 to 4400 on `127.0.0.1`, so stop a local node first. Measure a full block with `node measure.js`.

## Versions

Every payment and every block starts with a version number. Blocks are on 1, payments on 1 to 4, and the bridge rule's items on 5 and 6 (from 1.1.0, on a network with a bridge). Nodes refuse numbers they don't know, so a later version can add things like smart contracts without old nodes misreading them.

## Limits

- With few miners, someone could rent enough computers to rewrite recent blocks. Blocks up to the newest checkpoint can't be rewritten that way; newer ones can. The mainnet's newest checkpoint is block 25,640, and only nodes on 1.2.8 or later have it (block 5,820: 1.2.0 or later).
- Links between two nodes that both run 1.0.0 or later are encrypted (X25519 and ML-KEM-768 together). Links to older nodes are not. A node that breaks a rule is banned for a day.
- A serious break of SHA-256 would hurt this blockchain, like most others.
- The bridge rule can't see Robinhood Chain. If 6 of its 8 signers sign a wrong batch, it pays it, up to the daily limit, unless 2 signers pause it during its 30-block wait.
- If most miners leave at once, a block that comes 20 minutes or more after the last one needs half the work, and half again for every 10 minutes more. So the chain keeps moving while the difficulty catches up.
- A node keeps every balance and payment record in memory, and reads all its blocks again when it starts.
- A block on a losing branch waits in memory, not on disk, until its branch wins.
- Payments waiting for a block are lost if every node that has them stops.
- A waiting payment can't be cancelled or replaced.
- Signing isn't protected against someone who can measure the computer closely while it signs.
