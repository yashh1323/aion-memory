# Local HTTP service and browser console

From this directory, run `npm run web`. The service binds to `127.0.0.1:7077` by default. Open that address and enter the local bearer key. Startup prints the key file location. Set `AION_API_KEY` to supply your own key or `AION_PORT` to choose another port. The browser keeps the key in its tab session until you lock the console. `GET /health` and the console assets are public on loopback. Data routes require the bearer key and accept same-origin browser requests.

## Verified through the released SDK

The compatibility test loads the original, separately captured `supermemory@5.1.2` package into the test client. The running AION server loads its own implementation. The test uses three source excerpts from the frozen Node.js documentation corpus plus a fourth excerpt as an uploaded text file.

| Operation | What the test observes |
| --- | --- |
| `add`, `documents.batchAdd` | A single document and a two-document batch become readable. Another request with an invalid batch item demonstrates atomic rollback. The local batch limit is 600 documents. |
| `namespaces.list/get`, `list` | The created namespace appears in discovery. A page of one document reports three stored documents. |
| `documents.get`, `memories.get` | The original text round-trips. A document includes its chunks and extracted facts. A memory ID resolves to the source when the client requests it. |
| `search`, `profile` | The source and required supporting terms for the timers query appear in the returned results. The profile response contains static and dynamic arrays. |
| `documents.update`, `documents.uploadFile` | Partial metadata updates retain prior keys. Text uploaded through the SDK multipart encoder can be read back. |
| `memories.forget`, `documents.delete` | Forgetting an exact memory ID retains its source document. Deleting the disposable uploaded document makes its next read return HTTP 404. |

The authenticated `/session` identifies the local owner or a scoped grant. The owner can run `node access.cjs issue read-only public-reference` to issue a namespace credential, `node access.cjs list` to inspect grants, and `node access.cjs revoke <grant-id>` to revoke one. Issuing a grant prints its secret once. Both `read-only` and `read-write` grants restrict namespace discovery and access. The database stores grant key digests. Local indexing runs synchronously, so accepted writes can already report `done`.

## Browser proof

`node --test test-http.cjs` starts an isolated in-memory database and a loopback server on an ephemeral port. Its headless Chromium check signs in, opens a namespace, uploads the actual Node timers excerpt, opens the source, searches with its frozen question, opens the matching document, displays both profile sections, expands the document-to-memory graph, and locks the console. The tested host uses Microsoft Edge. Set `CHROMIUM_EXECUTABLE` on systems with a different installed Chromium executable.

[Executable tests](../test-http.cjs) · Frozen inputs and provenance (historical research artifact; not distributed) · [HTTP implementation](../api.cjs)
