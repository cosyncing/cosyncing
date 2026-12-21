#!/usr/bin/env bash
set -euo pipefail

# These packages come from Ubuntu. A failure at an unrelated vendor feed
# on the hosted image must not prevent fetching the Ubuntu package index.
sources=/etc/apt/sources.list.d/ubuntu.sources
if test -f "$sources"; then
  sudo apt-get update -o "Dir::Etc::sourcelist=$sources" \
    -o Dir::Etc::sourceparts=- -o APT::Get::List-Cleanup=false
else
  sudo apt-get update
fi
