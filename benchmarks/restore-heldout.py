"""Reconstruct the three frozen evaluation splits from the original public HotpotQA parquet.
No dataset text is redistributed here. Install duckdb and supply the exact pinned parquet.
"""
import hashlib,json,sys
from pathlib import Path
import duckdb
base=Path(__file__).resolve().parent
manifest=json.loads((base/'heldout-manifest.json').read_text(encoding='utf8'))
if len(sys.argv)!=3: raise SystemExit('Usage: python benchmarks/restore-heldout.py RESERVE.parquet OUTPUT_DIR')
src=Path(sys.argv[1]).resolve(); out=Path(sys.argv[2]).resolve()
def sha(b): return hashlib.sha256(b).hexdigest()
if sha(src.read_bytes())!=manifest['sha256']: raise SystemExit('Parquet SHA-256 mismatch')
wanted={entry['id'] for split in manifest['splits'] for entry in split['rows']}
connection=duckdb.connect(config={'threads':2})
connection.execute('CREATE TEMP TABLE wanted(id VARCHAR PRIMARY KEY)')
connection.executemany('INSERT INTO wanted VALUES (?)',[(x,) for x in sorted(wanted)])
data=connection.execute('SELECT p.id,p.question,p.answer,p.type,p.supporting_facts,p.context FROM read_parquet(?) p JOIN wanted w ON p.id=w.id',[str(src)]).fetchall()
rows={r[0]:r for r in data}
if set(rows)!=wanted: raise SystemExit('Missing benchmark IDs')
out.mkdir(parents=True,exist_ok=True)
for split in manifest['splits']:
    restored=[]
    for entry in split['rows']:
        uid,q,answer,kind,sf,context=rows[entry['id']]
        titles=context['title']; by_title={t:''.join(ss).strip() for t,ss in zip(titles,context['sentences'])}
        docs=[dict(title=t,text=by_title[t]) for t in entry['titles']]
        refs=[]
        for t,i in zip(sf['title'],sf['sent_id']):
            ss=context['sentences'][titles.index(t)]
            if 0<=i<len(ss) and ss[i].strip(): refs.append([t,ss[i].strip()])
        r=dict(id=uid,query=q,kind=kind,docs=docs,refs=refs,answer=answer)
        if 'prior_distractors' in entry:r['prior_distractors']=entry['prior_distractors']
        restored.append(r)
    blob=''.join(json.dumps(x,ensure_ascii=False)+'\n' for x in restored).encode('utf8')
    if sha(blob)!=split['sha256']: raise RuntimeError('Reconstructed split differs: '+split['name'])
    dest=out/split['name']
    if dest.exists() and dest.read_bytes()!=blob: raise RuntimeError('Existing split differs: '+str(dest))
    dest.write_bytes(blob)
    print(split['name'],len(restored),sha(blob))
