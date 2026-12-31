# Edit AION source documents as files

The file checkout exposes the text of one local AION namespace in an ordinary directory. Open its Markdown files in an editor or search them with `rg`. The generated `profile.md` contains the stable and recent profile entries at the time of export. A push writes edited source text through the store's replacement operation, which rebuilds the affected document's searchable entries.

From the `aion-memory` directory, use the same `AION_MEMORY_DB` setting as the service. Replace `$namespace` below with the namespace to edit and choose a fresh destination in an existing parent directory.

```powershell
$namespace = 'aion'
node smfs.cjs checkout $namespace ./memory-files
rg -n 'alignment' ./memory-files/documents
node smfs.cjs status $namespace ./memory-files
node smfs.cjs push $namespace ./memory-files
```

Each tracked filename includes a readable title and a hash of the document ID. The manifest `.aion-files.json` maps each file to its source URL, export-time metadata, document ID, creation timestamp, base version and content hash. UTF-8 document content survives export byte-for-byte. The manifest binds a checkout to its namespace and the physical path of its SQLite database.

## What a push does

| File state | Effect |
| --- | --- |
| `edited` | Replaces the stored text after checking the document's base version. A successful write advances the local baseline. |
| `incoming` | Leaves a newer database version in place. Check it out to a new directory to read or merge its changes. |
| `conflict` or `missing-document` | Stops the push during preflight. Both the user's file and the current database content remain available for comparison. |
| `missing-file` | Leaves the stored source in place. |
| `clean` or `converged` | Keeps the document as it is. A converged file matches the current database bytes and can advance its local baseline. |

A store write uses a version check inside a SQLite transaction. A push preflights all tracked documents, then commits each edit and checkpoints the manifest individually. If another process changes a later document mid-push, earlier commits can stand. Re-running status identifies the affected file. After an interruption between a completed database write and a manifest checkpoint, identical file and store bytes allow recovery. The per-checkout `.aion-push.lock` records the active process ID. If that process terminated abnormally, check the PID before removing its abandoned lock.

The command updates only tracked document contents. Extra files, renamed files, directories and edits to `profile.md` are ignored. Import new documents through the service's ingestion entry point. A fresh checkout also picks up newly created documents or an updated profile. The tool rejects symbolic-link directories, linked document files, unexpected manifest filenames, a mismatched namespace, and a checkout associated with another database. It accepts up to 8 MiB per tracked edit.

## Verification and scope

`node --test test-smfs.cjs` exercises the pinned Node.js documentation packaged in the verification corpus. It checks the published excerpt's SHA-256 after export, edits a real excerpt, checks the stored replacement, and confirms its original source URL and commit survive. The remaining tests exercise retry, deleting a local file, preserving unrelated files, divergent edits, linked files and a tampered manifest. Verification corpus (historical research artifact; not distributed) · Filesystem tests (historical regression, not distributed)

The reference SMFS documents a mounted filesystem, bidirectional background sync, configurable memory paths, ephemeral caching, and a live virtual profile. AION implements an explicit snapshot and edit workflow over its local store. Kernel mounts, background reconciliation, automatic path policies, shell-tool substitution, and remote sandbox-provider mounts remain outside this implementation. [Pinned SMFS mount specification](https://github.com/supermemoryai/supermemory/blob/6f73c2dbf3de328e99b1c5378ecfdefc6e0d6060/apps/docs/smfs/mount.mdx)
