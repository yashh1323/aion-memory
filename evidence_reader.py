"""Local text-only QA inference for AION. NDJSON over the owning MCP process's pipes."""
from collections import OrderedDict
import gc
import hashlib
import json
import os
import sys
from pathlib import Path

os.environ.update(HF_HUB_OFFLINE="1", TOKENIZERS_PARALLELISM="false", USE_TF="0", USE_FLAX="0")
import torch
from transformers.utils import import_utils

# A text-only process must not load optional image or audio extensions from the host.
import_utils._torchvision_available = False
import_utils._librosa_available = False
from transformers import AutoModelForQuestionAnswering, AutoTokenizer

root = Path(sys.argv[1])
if not torch.cuda.is_available():
    raise RuntimeError("CUDA unavailable")
torch.set_num_threads(2)

INFER_CACHE_MAX = 512
_infer_cache = OrderedDict()


def _cache_key(second, query, text):
    h = hashlib.blake2b(digest_size=16)
    h.update(b"2" if second else b"1")
    h.update(b"\x00")
    h.update(query.encode("utf-8", errors="replace"))
    h.update(b"\x00")
    h.update(text.encode("utf-8", errors="replace"))
    return h.digest()


def load_reader(directory):
    tokenizer = AutoTokenizer.from_pretrained(directory, local_files_only=True, trust_remote_code=False)
    model = AutoModelForQuestionAnswering.from_pretrained(
        directory, local_files_only=True, trust_remote_code=False, use_safetensors=True,
        torch_dtype=torch.float16, low_cpu_mem_usage=True
    ).eval().to("cuda")
    gc.collect()
    torch.cuda.empty_cache()
    return tokenizer, model


primary = load_reader(root)
secondary = None


@torch.inference_mode()
def infer(query, texts, second=False):
    global secondary
    if second and secondary is None:
        secondary = load_reader(Path(sys.argv[2]))
    tokenizer, model = secondary if second else primary
    queries = query if isinstance(query, list) else [query] * len(texts)
    out_results = [None] * len(texts)
    miss_indices = []
    miss_queries = []
    miss_texts = []
    miss_keys = []
    for idx, (q, t) in enumerate(zip(queries, texts)):
        key = _cache_key(second, q, t)
        cached = _infer_cache.get(key)
        if cached is not None:
            _infer_cache.move_to_end(key)
            out_results[idx] = cached
        else:
            miss_indices.append(idx)
            miss_queries.append(q)
            miss_texts.append(t)
            miss_keys.append(key)
    if not miss_indices:
        return out_results

    # Split long sources with overlap. A span must lie wholly in a passage,
    # not in the question, separator or padding.
    encoded = tokenizer(miss_queries, miss_texts, return_tensors="pt",
                        padding=True, truncation="only_second", max_length=512,
                        stride=64, return_overflowing_tokens=True,
                        return_offsets_mapping=True)
    windows = encoded.pop("overflow_to_sample_mapping").tolist()
    offsets = encoded.pop("offset_mapping")
    best = [None] * len(miss_texts)
    batch_size = 8
    for start in range(0, len(windows), batch_size):
        batch = {k: v[start:start+batch_size].to("cuda") for k, v in encoded.items()}
        out = model(**batch)
        left, right = out.start_logits.float(), out.end_logits.float()
        width = left.size(1)
        scores = left[:, :, None] + right[:, None, :]
        null = scores[:, 0, 0]
        columns = torch.arange(width, device="cuda")
        order = columns[None, :] - columns[:, None]
        # Byte-level tokenizers can assign a high score to a line break or
        # indentation. Never let empty offsets or whitespace win either end.
        valid = torch.tensor([
            [token == 1 and bool(miss_texts[windows[i]][a:b].strip())
             for token, (a,b) in zip(encoded.sequence_ids(i), offsets[i].tolist())]
            for i in range(start, start+len(left))], device="cuda")
        mask = (order >= 0) & (order < 48) & valid[:, :, None] & valid[:, None, :]
        top, idx = scores.masked_fill(~mask, -torch.inf).flatten(1).max(dim=1)
        for j,(margin,flat) in enumerate(zip((top-null).tolist(),idx.tolist())):
            row = start+j
            doc = windows[row]
            lo,hi = divmod(flat,width)
            a,b = offsets[row,lo,0].item(), offsets[row,hi,1].item()
            if b > a and (best[doc] is None or margin > best[doc]["margin"]):
                best[doc] = {"margin":round(margin,4),"span":miss_texts[doc][a:b]}
    if any(item is None for item in best):
        raise ValueError("No valid source span")
    for local_i, orig_i in enumerate(miss_indices):
        item = best[local_i]
        out_results[orig_i] = item
        key = miss_keys[local_i]
        _infer_cache[key] = item
        if len(_infer_cache) > INFER_CACHE_MAX:
            _infer_cache.popitem(last=False)
    return out_results


def send(payload):
    print(json.dumps(payload, allow_nan=False), flush=True)


if __name__ == "__main__":
    send({"ready": True})
    for line in sys.stdin.buffer:
        request = {}
        try:
            request = json.loads(line)
            result = infer(request["query"], request["texts"], request.get("second", False))
            send({"id":request["id"],"results":result})
        except Exception as exc:
            send({"id":request.get("id"),"error":type(exc).__name__})
