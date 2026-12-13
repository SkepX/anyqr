#!/bin/zsh
# The dispute take, then encode it. Private values come from the caller.
export PATH=/Users/skep/.nvm/versions/node/v22.22.1/bin:$PATH
cd "${0:A:h}"
rm -rf takes/s3
node s3-dispute.mjs > s3.log 2>&1
echo "exit $?" >> s3.log
for a in takes/s3/*/; do node encode.mjs $a >> s3.log 2>&1 && rm -rf $a/frames; done
