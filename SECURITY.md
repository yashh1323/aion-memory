# Security policy

This is an experimental alpha. Report security problems privately through GitHub's private vulnerability reporting when enabled, or contact the repository owner without including real credentials or private memory data. Include a minimal synthetic reproduction.

- HTTP binds to 127.0.0.1 by default. Avoid external exposure without a separate threat model, TLS and appropriate authentication.
- Store bearer keys, cloud connector tokens, local memory and .aion project notes outside source control. Use explicit namespace grants with least privilege.
- Imported remote or local content is untrusted. The bounded streaming HTML extractor rejects excessive input, token count, nesting and output. Dependency advisories should be checked regularly; the current audit is a point-in-time check.
- Forgetting and permanent redaction do not guarantee unrecoverable disk erasure or removal from backups. Test deletions with synthetic data.
- No guarantee of comprehensive prompt-injection prevention, security certification or sandboxing of external agents is made.
