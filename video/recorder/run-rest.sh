#!/bin/zsh
# After take 1 is encoded: the dispute take, then the 10-minute reclaim take.
cd "${0:A:h}"
until grep -q "^encoded" s1.run.log 2>/dev/null; do sleep 5; done
./run-one.sh s3t-dispute.mjs s3
./run-one.sh s2-reclaim.mjs s2
echo "all takes done" > rest.done
