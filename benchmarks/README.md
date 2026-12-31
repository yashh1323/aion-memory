# Reproducible held-out retrieval benchmarks

Recorded research runs on Dec 31, 2026 are preserved as aggregate JSON in [heldout-recorded-results.json](heldout-recorded-results.json). They precede the release's HTML-parser dependency remediation; they are not a new end-to-end accuracy claim.

Source: [HotpotQA research dataset](https://hotpotqa.github.io/) ([Hugging Face distractor configuration](https://huggingface.co/datasets/hotpotqa/hotpot_qa)). HotpotQA contains Wikipedia-derived excerpts; consult its dataset terms and original article attribution. This repository distributes only query IDs, article-title order, aggregate results and SHA-256 checksums, not the full article or question text.

Download `distractor/train-00001-of-00002.parquet` from that source. The expected SHA-256 is in [heldout-manifest.json](heldout-manifest.json). Refuse mismatching input. Install duckdb in a Python environment and run:

```sh
python -m pip install duckdb==2.0.1
python benchmarks/restore-heldout.py path/to/train-00001-of-00002.parquet benchmarks/data
```

The script reconstructs all 9,000 frozen rows, in their original ordering, from the recorded IDs and document ordering. Every split must match its original byte-level SHA-256. The data folder is ignored by Git.

Set up the optional dual CUDA reader profile in [docs/GPU.md](../docs/GPU.md), then run:

```sh
node benchmarks/eval-heldout.cjs benchmarks/data benchmarks/data/local-results.json
```

This evaluates the trained lexical pair ranker and adaptive semantic verifier over each ten-document pool, verifies citation offsets for returned passages, counts correct pairs, wrong pairs, both supporting sentences and false matches on removal of each required source. It bypasses ordinary database candidate retrieval, so it does not measure end-to-end candidate recall. Each of three splits has 3,000 complete inputs and 6,000 missing-source controls. The Windows Python working-set sampling is platform-specific and may include other matching reader processes. GPU VRAM is not included.

| Split | Lexical strict pair | Adaptive strict pair | Adaptive both excerpts | Adaptive wrong pairs | Adaptive missing-source errors |
|---|---:|---:|---:|---:|---:|
| Release | 1251/3000 | 1317/3000 | 1227/3000 | 10 | 31/6000 |
| Fresh | 1241/3000 | 1272/3000 | 1180/3000 | 10 | 34/6000 |
| Untouched | 1239/3000 | 1295/3000 | 1217/3000 | 6 | 42/6000 |

These held-out questions and support documents were selected to avoid prior evaluation/support examples; some distractors recur. The adaptive verifier is more accurate but slower and consumes more memory. It still returns six wrong pairs on the untouched split, where 56.83% of questions do not receive the correct strict pair. Reported precision conditions on nonempty pair output. Results measure retrieval rather than generated answers. Do not compare these numbers with other evaluations without matching task, data, abstention and scoring definitions.

The 160-query historical comparison is separately reported in README; no raw hosted receipts or copyrighted datasets are redistributed in this preview. Exact replication of the hosted comparison requires the original licensed input bundle and equivalent hosted configuration, which are not included.
