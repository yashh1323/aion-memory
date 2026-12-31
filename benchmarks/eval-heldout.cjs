'use strict';
// Evaluate frozen baseline-lexical-gbdt AND dual-reader-adaptive side-by-side on
// release_test.jsonl, fresh_independent_3000.jsonl, and final_untouched_3000.jsonl
// with 100% UTF-16 offset verification, latency, and combined Node+Python RSS tracking.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const es = require(path.resolve(__dirname,'../evidence-search.cjs'));
const { pairedSemantic } = require(path.resolve(__dirname,'../evidence-semantic.cjs'));
const weights = require(path.resolve(__dirname,'../evidence-weights.cjs'));
const sentWeights = require(path.resolve(__dirname,'../sentence-weights.cjs'));
const reader = require(path.resolve(__dirname,'../strong-reader.cjs'));
const { relevance } = require(path.resolve(__dirname,'../answerability.cjs'));

const inputDir=path.resolve(process.argv[2]||'benchmarks/data');
const manifest=require('./heldout-manifest.json');
const hash=b=>require('node:crypto').createHash('sha256').update(b).digest('hex');
const SPLITS=manifest.splits.map(x=>[x.name,path.join(inputDir,x.name)]);
for(const [name,file] of SPLITS){const spec=manifest.splits.find(x=>x.name===name);if(hash(fs.readFileSync(file))!==spec.sha256)throw Error('Dataset hash mismatch: '+name);}


function readerPythonRssMB() {
  try {
    const out = execFileSync('powershell.exe', [
      '-NoProfile', '-Command',
      "(Get-CimInstance Win32_Process -Filter \"Name='python.exe'\" | Where-Object { $_.CommandLine -like '*evidence_reader.py*' } | Measure-Object WorkingSetSize -Sum).Sum",
    ], { encoding: 'utf8', windowsHide: true }).trim();
    const bytes = Number(out);
    return Number.isFinite(bytes) && bytes > 0 ? +(bytes / 1048576).toFixed(1) : 0;
  } catch {
    return 0;
  }
}

async function evalOne(splitName, rows, label, fn, measurePy) {
  let good = 0, wrong = 0, bothPrimary = 0, bothAll = 0, falseMatches = 0, offsetChecks = 0;
  let compGood = 0, brGood = 0;
  let peakNodeRss = process.memoryUsage().rss;
  const latencies = [];
  const t0 = performance.now();

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const pool = row.docs.map(d => ({ ...d, documentId: d.title, sourceStart: 0 }));
    const support = [...new Set(row.refs.map(x => x[0]))];
    const q0 = performance.now();
    const passages = await fn(row.query, pool);
    latencies.push(performance.now() - q0);

    for (const p of passages) {
      const src = pool.find(d => d.title === p.title);
      assert.equal(src.text.slice(p.sourceStart, p.sourceEnd), p.text, `Offset mismatch on ${splitName} ${row.id}`);
      offsetChecks++;
      if (p.supportingQuote) {
        assert.equal(src.text.slice(p.supportingQuote.sourceStart, p.supportingQuote.sourceEnd), p.supportingQuote.text, `SupportingQuote offset mismatch on ${splitName} ${row.id}`);
        offsetChecks++;
      }
    }
    if (passages.length === 2) {
      const exact = passages.every(p => support.includes(p.title));
      if (exact) {
        good++;
        if (row.kind === 'comparison') compGood++; else brGood++;
        if (passages.every(p => row.refs.some(([t, s]) => t === p.title && p.text.includes(s)))) bothPrimary++;
        if (passages.every(p => row.refs.some(([t, s]) => t === p.title && (p.text.includes(s) || (p.supportingQuote && p.supportingQuote.text.includes(s)))))) bothAll++;
      } else {
        wrong++;
      }
    }
    for (const drop of support) {
      const fp = await fn(row.query, pool.filter(d => d.title !== drop));
      if (fp.length > 0) falseMatches++;
    }
    if (i % 150 === 149) {
      const rss = process.memoryUsage().rss;
      if (rss > peakNodeRss) peakNodeRss = rss;
    }
    if ((i + 1) % 1000 === 0) {
      console.error(`  [${splitName} | ${label}] ${i + 1}/${rows.length} (${((performance.now() - t0) / 1000).toFixed(1)}s)`);
    }
  }
  const totalSec = (performance.now() - t0) / 1000;
  latencies.sort((a, b) => a - b);
  const medMs = latencies[Math.floor(latencies.length / 2)] || 0;
  const meanMs = latencies.reduce((a, b) => a + b, 0) / Math.max(1, latencies.length);
  const p95Ms = latencies[Math.floor(latencies.length * 0.95)] || 0;
  const nodeRssMB = +(peakNodeRss / 1048576).toFixed(1);
  const pyRssMB = measurePy ? readerPythonRssMB() : 0;

  const res = {
    split: splitName,
    label,
    n: rows.length,
    strictPair: `${good}/${rows.length} (${(100 * good / rows.length).toFixed(2)}%)`,
    compGood,
    brGood,
    bothPrimary: `${bothPrimary}/${rows.length} (${(100 * bothPrimary / rows.length).toFixed(2)}%)`,
    bothAllEvidence: `${bothAll}/${rows.length} (${(100 * bothAll / rows.length).toFixed(2)}%)`,
    wrongPairs: wrong,
    precision: `${(100 * good / Math.max(1, good + wrong)).toFixed(2)}%`,
    missFalseMatches: `${falseMatches}/${rows.length * 2} (${(100 * falseMatches / (rows.length * 2)).toFixed(3)}%)`,
    offsetChecks,
    totalSec: +totalSec.toFixed(1),
    medMs: +medMs.toFixed(1),
    meanMs: +meanMs.toFixed(1),
    p95Ms: +p95Ms.toFixed(1),
    nodePeakRssMB: nodeRssMB,
    readerPythonRssMB: pyRssMB,
    combinedPeakRssMB: +(nodeRssMB + pyRssMB).toFixed(1),
  };
  console.log(JSON.stringify(res, null, 2));
  return res;
}

(async () => {
  if(!await reader.inspect('Who is Alice?', ['Alice is a scientist.'], false))throw Error('Primary CUDA reader unavailable');
  if(!await reader.inspect('Who is Alice?', ['Alice is a scientist.'], true))throw Error('Secondary CUDA reader unavailable');
  await relevance('Who is Alice?', ['Alice is a scientist.']);

  const all = [];
  for (const [name, fp] of SPLITS) {
    const rows = fs.readFileSync(fp, 'utf8').trim().split(/\r?\n/).map(JSON.parse);
    all.push(await evalOne(name, rows, 'baseline-lexical-gbdt', (q, pool) => es.paired(q, pool, weights, sentWeights), false));
    all.push(await evalOne(name, rows, 'dual-reader-adaptive', (q, pool) => pairedSemantic(q, pool, weights, sentWeights, es), true));
  }
  const outFile = path.resolve(process.argv[3] || 'benchmarks/data/heldout-local-results.json');
  fs.writeFileSync(outFile, JSON.stringify(all, null, 2));
  console.log('SAVED ->', outFile);
  reader.close();
  process.exit(0);
})().catch(e => { console.error(e); reader.close(); process.exit(1); });
