#!/bin/zsh
# The proof take (3b), then encode it. Private values come from the caller.
export PATH=/Users/skep/.nvm/versions/node/v22.22.1/bin:$PATH
cd "${0:A:h}"
rm -rf takes/s3b
node s3b-prove.mjs > s3b.log 2>&1
echo "exit $?" >> s3b.log
for a in takes/s3b/*/; do node encode.mjs $a >> s3b.log 2>&1 && rm -rf $a/frames; done
