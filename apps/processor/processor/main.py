from __future__ import annotations

import hmac
import logging
import os
import time
from functools import lru_cache

from fastapi import Depends, FastAPI, Header, HTTPException, Request
from starlette.concurrency import run_in_threadpool

from .embeddings import create_embedder
from .models import AdjudicateRequest, EmbedRequest, ExtractRequest, PlanRequest, SynthesizeRequest
from .parsers import UnreadableDocument, parse
from .providers import LlmProvider, ProviderConfigError, ProviderError, create_provider

logging.basicConfig(level=os.getenv("LOG_LEVEL", "info").upper(),
                    format='{"time":"%(asctime)s","level":"%(levelname)s","service":"processor","logger":"%(name)s","msg":"%(message)s"}')
log = logging.getLogger("processor")
TOKEN = os.getenv("PROCESSOR_TOKEN", "dev-internal-token")
if os.getenv("NODE_ENV") == "production" and TOKEN == "dev-internal-token":
    raise RuntimeError("Set PROCESSOR_TOKEN before running in production.")
MAX_BODY = int(os.getenv("MAX_UPLOAD_MB", "50")) * 1024 * 1024 + 1024

embedder = create_embedder()


def authorize(x_internal_token: str = Header(default="")):
    if not hmac.compare_digest(x_internal_token.encode(), TOKEN.encode()):
        raise HTTPException(401, "Invalid internal token")


@lru_cache(maxsize=64)
def _cached(provider, model, base_url, key):
    return create_provider(provider, model, base_url, key)


def llm(x_llm_provider: str | None = Header(default=None), x_llm_model: str | None = Header(default=None),
        x_llm_base_url: str | None = Header(default=None), x_llm_key: str | None = Header(default=None)) -> LlmProvider:
    try:
        return _cached(x_llm_provider, x_llm_model, x_llm_base_url, x_llm_key)
    except ProviderConfigError as e:
        raise HTTPException(400, str(e)) from e


app = FastAPI(title="Knowledge processor", docs_url=None, redoc_url=None, openapi_url=None)


@app.middleware("http")
async def access_log(request: Request, call_next):
    t = time.perf_counter()
    response = await call_next(request)
    if request.url.path != "/health":
        log.info("%s %s %d %.0fms", request.method, request.url.path, response.status_code, (time.perf_counter() - t) * 1000)
    return response


async def run(fn, req):
    try:
        result, usage = await run_in_threadpool(fn, req)
    except ProviderConfigError as e:
        raise HTTPException(400, str(e)) from e
    except ProviderError as e:
        raise HTTPException(503, str(e)) from e
    return {"result": result.model_dump(by_alias=True), "usage": usage.model_dump()}


@app.get("/health")
def health():
    try:
        p = create_provider()
        name, model, ok = p.name, p.model, True
    except ProviderConfigError:
        name, model, ok = os.getenv("LLM_PROVIDER", "none"), "", False
    return {"status": "ok", "llm_provider": name, "llm_model": model, "llm_configured": ok,
            "embedding_model": embedder.name, "embedding_dim": embedder.dim}


@app.post("/v1/parse", dependencies=[Depends(authorize)])
async def parse_document(request: Request, format: str, filename: str = ""):
    data = bytearray()
    async for part in request.stream():
        data += part
        if len(data) > MAX_BODY:
            raise HTTPException(413, "File too large")
    try:
        return await run_in_threadpool(parse, bytes(data), format)
    except UnreadableDocument as e:
        raise HTTPException(422, str(e)) from e


@app.post("/v1/extract", dependencies=[Depends(authorize)])
async def extract(req: ExtractRequest, p: LlmProvider = Depends(llm)):
    return await run(p.extract, req)


@app.post("/v1/adjudicate", dependencies=[Depends(authorize)])
async def adjudicate(req: AdjudicateRequest, p: LlmProvider = Depends(llm)):
    return await run(p.adjudicate, req)


@app.post("/v1/plan", dependencies=[Depends(authorize)])
async def plan(req: PlanRequest, p: LlmProvider = Depends(llm)):
    return await run(p.plan, req)


@app.post("/v1/synthesize", dependencies=[Depends(authorize)])
async def synthesize(req: SynthesizeRequest, p: LlmProvider = Depends(llm)):
    return await run(p.synthesize, req)


@app.post("/v1/embed", dependencies=[Depends(authorize)])
async def embed(req: EmbedRequest):
    vectors = await run_in_threadpool(embedder.embed, req.texts, req.kind) if req.texts else []
    return {"model": embedder.name, "dim": embedder.dim, "vectors": vectors}
