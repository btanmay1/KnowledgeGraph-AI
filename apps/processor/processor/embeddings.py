"""Embedding providers behind one interface."""
from __future__ import annotations

import hashlib
import logging
import os
import tarfile
import threading
from pathlib import Path
from typing import Protocol

import numpy as np

log = logging.getLogger("processor.embeddings")


class Embedder(Protocol):
    name: str
    dim: int

    def embed(self, texts: list[str], kind: str) -> list[list[float]]: ...


class MiniLmEmbedder:
    """all-MiniLM-L6-v2 on CPU through ONNX Runtime. Weights are fetched once and checked by hash."""

    name = "all-MiniLM-L6-v2"
    dim = 384
    URL = "https://chroma-onnx-models.s3.amazonaws.com/all-MiniLM-L6-v2/onnx.tar.gz"
    SHA256 = "913d7300ceae3b2dbc2c50d1de4baacab4be7b9380491c27fab7418616a16ec3"

    def __init__(self, cache: Path):
        self.dir = cache / self.name
        self._lock = threading.Lock()
        self._session = None
        self._tok = None

    def download(self) -> None:
        if (self.dir / "onnx" / "model.onnx").exists():
            return
        import httpx

        self.dir.mkdir(parents=True, exist_ok=True)
        archive = self.dir / "model.tar.gz.part"
        digest = hashlib.sha256()
        log.info("downloading embedding model %s", self.name)
        with httpx.stream("GET", self.URL, timeout=120, follow_redirects=True) as r, archive.open("wb") as f:
            r.raise_for_status()
            for part in r.iter_bytes():
                digest.update(part)
                f.write(part)
        if digest.hexdigest() != self.SHA256:
            archive.unlink()
            raise RuntimeError("Embedding model checksum mismatch; refusing to load it.")
        with tarfile.open(archive) as t:
            t.extractall(self.dir, filter="data")
        archive.unlink()

    def _load(self):
        with self._lock:
            if self._session is None:
                import onnxruntime as ort
                from tokenizers import Tokenizer

                self.download()
                tok = Tokenizer.from_file(str(self.dir / "onnx" / "tokenizer.json"))
                tok.enable_truncation(max_length=256)
                tok.enable_padding(pad_id=0, pad_token="[PAD]")
                opts = ort.SessionOptions()
                opts.intra_op_num_threads = int(os.getenv("EMBEDDING_THREADS", "2"))
                self._tok = tok
                self._session = ort.InferenceSession(str(self.dir / "onnx" / "model.onnx"), opts, providers=["CPUExecutionProvider"])
        return self._session, self._tok

    def embed(self, texts, kind):
        session, tok = self._load()
        out = []
        for i in range(0, len(texts), 32):
            enc = tok.encode_batch(texts[i:i + 32])
            ids = np.array([e.ids for e in enc], dtype=np.int64)
            mask = np.array([e.attention_mask for e in enc], dtype=np.int64)
            hidden = session.run(None, {"input_ids": ids, "attention_mask": mask, "token_type_ids": np.zeros_like(ids)})[0]
            m = mask[..., None].astype(np.float32)
            v = (hidden * m).sum(1) / np.clip(m.sum(1), 1e-9, None)
            v /= np.clip(np.linalg.norm(v, axis=1, keepdims=True), 1e-12, None)
            out.extend(np.round(v, 6).tolist())
        return out


class OpenAICompatibleEmbedder:
    """Any server that implements the OpenAI embeddings endpoint."""

    def __init__(self, model: str, dim: int, base_url: str | None, api_key: str):
        from openai import OpenAI

        self.name, self.dim = model, dim
        self._client = OpenAI(api_key=api_key, base_url=base_url or None)

    def embed(self, texts, kind):
        r = self._client.embeddings.create(model=self.name, input=texts)
        vectors = [d.embedding for d in sorted(r.data, key=lambda d: d.index)]
        if vectors and len(vectors[0]) != self.dim:
            raise RuntimeError(f"Model returned {len(vectors[0])} dimensions, EMBEDDING_DIM is {self.dim}.")
        return vectors


def create_embedder() -> Embedder:
    if os.getenv("EMBEDDING_PROVIDER", "local") == "openai":
        return OpenAICompatibleEmbedder(os.environ["EMBEDDING_MODEL"], int(os.environ["EMBEDDING_DIM"]),
                                        os.getenv("EMBEDDING_BASE_URL"), os.environ["EMBEDDING_API_KEY"])
    return MiniLmEmbedder(Path(os.getenv("MODEL_CACHE", "./models")))
