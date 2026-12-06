#!/bin/sh
# Wait until 1-minute loadavg <= 24 (brief LOAD RULE), then print GO.
while :; do
  L=$(cut -d' ' -f1 /proc/loadavg)
  ok=$(awk -v l="$L" 'BEGIN{print (l<=24)?1:0}')
  if [ "$ok" = "1" ]; then echo "$(date +%H:%M:%S) GO load=$L"; exit 0; fi
  echo "$(date +%H:%M:%S) waiting load=$L"
  sleep 120
done
