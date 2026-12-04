---
"kkrpc": patch
---

A refused or failed streaming request no longer waits for each decoded stream reference to be released before replying. Streams are now released concurrently in the background, so a request carrying many stream refs cannot stall the error reply for 30 s per stream.
