---
"kkrpc": patch
---

Harden incoming request paths: `__proto__`, `constructor`, `prototype` and members inherited from `Object.prototype`/`Function.prototype` can no longer be reached through `get`, `set`, `call` or `new` (fixes prototype pollution via `{op:"set", p:["__proto__", ...]}`). Add an `operations` channel option (for example `["call"]`) to restrict which operations a remote peer may perform.

Also: a failed `set` (for example on a frozen object) now returns an error instead of success, a method call resolves its path once (a getter on the path runs once, and forbidden names are refused before any getter runs), and the `operations` check runs before argument decoding and plugins and also covers remote-reference get/set/call. Behaviour change: properties named `constructor` or `prototype` can no longer be read through RPC paths.
