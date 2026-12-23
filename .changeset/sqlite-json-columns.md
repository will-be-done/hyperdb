---
"@will-be-done/hyperdb": minor
---

`AsyncSQLStatement.values()` receives an optional `{ jsonColumns }` naming the result columns that hold stored row JSON. An adapter may return those columns already parsed, so one that decodes rows from a serialized reply (a native bridge or a worker) does not encode the JSON twice. Adapters that ignore it keep working; `values()` now returns `unknown[][]`.
