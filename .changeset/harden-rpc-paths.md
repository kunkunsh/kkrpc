---
"kkrpc": patch
---

Harden incoming request paths: `__proto__`, `constructor`, `prototype` and members inherited from `Object.prototype`/`Function.prototype` can no longer be reached through `get`, `set`, `call` or `new` (fixes prototype pollution via `{op:"set", p:["__proto__", ...]}`). Add an `operations` channel option (for example `["call"]`) to restrict which operations a remote peer may perform.
