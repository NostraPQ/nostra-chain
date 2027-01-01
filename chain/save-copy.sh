#!/bin/sh
# Keeps a copy of the blocks, the node count and the count of refused tries, and deletes all but the newest 7.
# The node can keep running. Use it once a day from a timer on the server:
#   save-copy.sh <blocks folder> <folder for the copies>                        a network without a faucet, like mainnet
#   save-copy.sh <blocks folder> <faucet wallet file> <folder for the copies>   with the faucet's wallet file, as before
# A copy is checked before it gets its name: the packed blocks must unpack to exactly the bytes that were copied.
set -eu
[ $# -eq 2 ] || [ $# -eq 3 ] || { echo "Use: save-copy.sh <blocks folder> [faucet wallet file] <folder for the copies>"; exit 1; }
if [ $# -eq 3 ]; then faucet=$2; copies=$3; else faucet=; copies=$2; fi
umask 077
mkdir -p "$copies"
new="$copies/nostra-$(date -u +%Y-%m-%d-%H%M%S)"
mkdir "$new.part"
# A copy that fails (a full disk, say) takes its unfinished folder with it, and one left by a run that was killed goes after a day.
trap 'rm -rf "$new.part"' EXIT
trap 'exit 1' HUP INT TERM
find "$copies" -maxdepth 1 -type d -name 'nostra-*.part' -mtime +0 -exec rm -rf {} +
cp "$1/blocks.dat" "$new.part/blocks.dat"
for extra in nodes.json refused.json; do
  if [ -f "$1/$extra" ]; then cp "$1/$extra" "$new.part/$extra"; fi
done
if [ -n "$faucet" ]; then cp "$faucet" "$new.part/faucet.json"; fi
sum() { if command -v sha256sum >/dev/null 2>&1; then sha256sum | cut -d' ' -f1; else shasum -a 256 | cut -d' ' -f1; fi; }
before=$(sum < "$new.part/blocks.dat")
gzip "$new.part/blocks.dat"
after=$(gzip -dc "$new.part/blocks.dat.gz" | sum)
[ "$before" = "$after" ] || { echo "The packed copy doesn't unpack to the same bytes. Nothing was kept."; exit 1; }
echo "$before  blocks.dat" > "$new.part/SHA256SUMS"
mv "$new.part" "$new" # only finished copies get their real name
trap - EXIT
ls -d "$copies"/nostra-*[0-9] | sort -r | tail -n +8 | while IFS= read -r old; do rm -r "$old"; done
echo "Saved $new ($(du -sh "$new" | cut -f1))."
