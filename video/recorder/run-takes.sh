#!/bin/zsh
# Record a take, encode it, delete its frames (the disk is tight).
export PATH=/Users/skep/.nvm/versions/node/v22.22.1/bin:$PATH
cd "${0:A:h}"
for t in "$@"; do
  rm -rf takes/$t
  node $t-*.mjs || echo "TAKE $t FAILED"
  for a in takes/$t/*/; do node encode.mjs $a && rm -rf $a/frames; done
  df -h /Users/skep | tail -1
done
