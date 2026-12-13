#!/bin/zsh
# ./run-one.sh <script.mjs> <take> : record one take, encode it, drop its frames.
export PATH=/Users/skep/.nvm/versions/node/v22.22.1/bin:$PATH
cd "${0:A:h}"
s=$1; t=$2; log=$t.run.log
rm -rf takes/$t
node $s > $log 2>&1
echo "exit $?" >> $log
for a in takes/$t/*/; do node encode.mjs $a >> $log 2>&1 && rm -rf $a/frames; done
echo "encoded" >> $log
