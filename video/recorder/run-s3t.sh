#!/bin/zsh
export PATH=/Users/skep/.nvm/versions/node/v22.22.1/bin:$PATH
cd "${0:A:h}"
rm -rf takes/s3 ../anyqr-demo/assets/takes/s3-* ../anyqr-demo/assets/takes/s3b-*
node s3t-dispute.mjs > s3t.log 2>&1
echo "exit $?" >> s3t.log
for a in takes/s3/*/; do node encode.mjs $a >> s3t.log 2>&1 && rm -rf $a/frames; done
echo "encoded" >> s3t.log
