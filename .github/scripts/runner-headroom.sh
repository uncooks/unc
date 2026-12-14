#!/bin/sh
# Gives a GitHub-hosted Ubuntu runner room for this repo's heaviest steps.
# Usage: runner-headroom.sh <swap-GiB>
#
# A standard runner has 16 GB of RAM (7-8 GB while the repo is private) and
# about 14 GB of free disk. The type-aware check, `next build` and the cold Rust
# test build each peak above that (see the matching GitLab jobs), so this frees
# the preinstalled SDKs no job here uses and adds a swap file sized for the job.
set -eu

swap_gib=${1:?usage: runner-headroom.sh <swap-GiB>}

sudo rm -rf /usr/share/dotnet /usr/local/lib/android /opt/ghc /usr/local/.ghcup \
  /opt/hostedtoolcache/CodeQL /usr/share/swift

# The image's own swap file is small; replace it with one of the requested size.
# /mnt is the runner's scratch disk when the image mounts one.
sudo swapoff -a
dir=/
if mountpoint -q /mnt; then
  avail=$(df --output=avail -BG /mnt | tail -n 1 | tr -dc 0-9)
  if [ "$avail" -gt "$((swap_gib + 4))" ]; then dir=/mnt; fi
fi
swapfile="$dir/unc-swapfile"
sudo rm -f /mnt/swapfile /swapfile.img /swapfile "$swapfile"
sudo fallocate -l "${swap_gib}G" "$swapfile"
sudo chmod 600 "$swapfile"
sudo mkswap "$swapfile" >/dev/null
sudo swapon "$swapfile"

nproc
free -h
df -h / "$dir"
