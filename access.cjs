'use strict';
const { createHash, randomBytes, randomUUID, timingSafeEqual } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const roles = new Set(['read-only','read-write']);
const digest = value => createHash('sha256').update(value).digest();
const error = (status, message) => Object.assign(new Error(message), {status});
function metadata(row) {
  return { id:row.id, role:row.role, namespaces:JSON.parse(row.namespaces), createdAt:row.created_at };
}

class Access {
  constructor(db, ownerKey) {
    if (typeof ownerKey !== 'string' || !ownerKey.length) throw Error('A local API credential is required');
    this.ownerHash = digest(ownerKey);
    this.db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS local_api_grants (
      id TEXT PRIMARY KEY, digest BLOB NOT NULL UNIQUE,
      role TEXT NOT NULL CHECK(role IN ('read-only','read-write')),
      namespaces TEXT NOT NULL, created_at TEXT NOT NULL
    )`);
  }
  authenticate(header) {
    if (typeof header !== 'string' || !header.startsWith('Bearer ') || header.length === 7) {
      throw error(401,'A valid local bearer key is required');
    }
    const hash = digest(header.slice(7));
    if (timingSafeEqual(hash,this.ownerHash)) return {owner:true};
    const row = this.db.prepare('SELECT id,role,namespaces,created_at FROM local_api_grants WHERE digest=?').get(hash);
    if (!row) throw error(401,'A valid local bearer key is required');
    return metadata(row);
  }
  issue({role,namespaces}) {
    if (!roles.has(role) || !Array.isArray(namespaces) || !namespaces.length ||
      namespaces.some(ns => typeof ns !== 'string' || !ns.trim() || ns.length > 128 || ns.includes('\0'))) {
      throw error(400,'Provide a read-only or read-write role and one or more explicit namespace names');
    }
    const key = 'aion_grant_' + randomBytes(32).toString('base64url');
    const id = randomUUID(), createdAt = new Date().toISOString();
    namespaces = [...new Set(namespaces)];
    this.db.prepare('INSERT INTO local_api_grants (id,digest,role,namespaces,created_at) VALUES (?,?,?,?,?)')
      .run(id,digest(key),role,JSON.stringify(namespaces),createdAt);
    return {id,role,namespaces,createdAt,key};
  }
  list() {
    return this.db.prepare('SELECT id,role,namespaces,created_at FROM local_api_grants ORDER BY created_at,id').all().map(metadata);
  }
  revoke(id) {
    if (!this.db.prepare('DELETE FROM local_api_grants WHERE id=?').run(id).changes) throw error(404,'Grant not found');
    return {id,revoked:true};
  }
}

function authorizeNamespace(principal, ns, method, route) {
  if (principal.owner) return;
  if (!principal.namespaces.includes(ns)) throw error(403,'Namespace access denied');
  if (principal.role === 'read-write' || method === 'GET') return;
  const [, , resource, op] = route;
  const readPost = (route.length === 3 && ['search','profile','check-duplicate'].includes(resource)) ||
    (route.length === 4 && resource === 'list' && ['documents','memories','chunks'].includes(op));
  if (method !== 'POST' || !readPost) throw error(403,'Write access required');
}

async function cli([action,...args]) {
  let method, suffix = '', body;
  if (action === 'issue' && args.length >= 2) {
    method='POST'; body={role:args[0],namespaces:args.slice(1)};
  } else if (action === 'list' && args.length === 0) {
    method='GET';
  } else if (action === 'revoke' && args.length === 1) {
    method='DELETE'; suffix='/'+encodeURIComponent(args[0]);
  } else throw Error('Usage: node access.cjs issue <read-only|read-write> <namespace> [namespace ...] | list | revoke <grant-id>');
  const {database} = require('./import.cjs');
  const key = process.env.AION_API_KEY || fs.readFileSync(path.join(path.dirname(database()),'api-key'),'utf8').trim();
  const port = Number(process.env.AION_PORT || 7077);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid local API port');
  const res = await fetch('http://127.0.0.1:'+port+'/access/grants'+suffix,{
    method, redirect:'error', headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify(body),
  });
  const result = await res.json();
  if (!res.ok) throw Error(result.error || 'Local grant operation failed');
  console.log(JSON.stringify(result,null,2));
}
if (require.main === module) cli(process.argv.slice(2)).catch(err => { console.error(err.message); process.exitCode=1; });
module.exports = { Access, authorizeNamespace };
