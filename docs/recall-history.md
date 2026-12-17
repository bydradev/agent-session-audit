# Recall history

Earlier recall runs of the invented fixture (`fixtures/recall/generate.mjs`),
kept for the record. Current results are in the README.

## First three runs, one comparison each

These ran before quotes were required to be exact; run 1 also predates the
25% token margin.

| Run | Full transcript | Cut to 1M | Cut to 200K |
| --- | --- | --- | --- |
| 1 | 4 verified, 1 unverified | 3 kept, 1 lost, 1 extra | 2 kept, 2 lost |
| 2 | 1 verified, 4 unverified | 0 kept, 1 lost, 2 extra | 1 kept, 0 lost |
| 3 | 5 verified, 0 unverified | 3 kept, 2 lost | 0 kept, 5 lost, 2 extra |

Every unverified finding there was later traced to a quote that exists word
for word in a different event than the one cited: the evidence was right, the
event id was wrong. That led to relocation (correct the event id when exactly
one other event contains the quote) and to exact-quote prompting.
