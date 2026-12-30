"""LLM providers behind one interface. Each returns a validated pydantic object and token usage."""
from __future__ import annotations

import logging
import os
from typing import Protocol, TypeVar

from pydantic import BaseModel, ValidationError

from . import heuristics, prompts
from .models import (AdjudicateRequest, Adjudication, Extraction, ExtractRequest, Plan, PlanRequest,
                     Synthesis, SynthesizeRequest, Usage)

log = logging.getLogger("processor.providers")
T = TypeVar("T", bound=BaseModel)


class ProviderError(RuntimeError):
    """Worth retrying: rate limit, outage, malformed output."""


class ProviderConfigError(ValueError):
    """Retrying cannot help: bad key, unknown model."""


class LlmProvider(Protocol):
    name: str
    model: str

    def extract(self, req: ExtractRequest) -> tuple[Extraction, Usage]: ...
    def adjudicate(self, req: AdjudicateRequest) -> tuple[Adjudication, Usage]: ...
    def plan(self, req: PlanRequest) -> tuple[Plan, Usage]: ...
    def synthesize(self, req: SynthesizeRequest) -> tuple[Synthesis, Usage]: ...


class PromptedProvider:
    """Shared behaviour of real models. Subclasses implement one structured call."""

    name: str
    model: str

    def complete(self, system: str, user: str, schema: type[T], effort: str) -> tuple[T, Usage]:
        raise NotImplementedError

    def extract(self, req):
        return self.complete(*prompts.extraction(req), Extraction, "low")

    def adjudicate(self, req):
        return self.complete(*prompts.adjudication(req), Adjudication, "low")

    def plan(self, req):
        return self.complete(*prompts.plan(req), Plan, "medium")

    def synthesize(self, req):
        return self.complete(*prompts.synthesis(req), Synthesis, "medium")


class AnthropicProvider(PromptedProvider):
    name = "anthropic"

    def __init__(self, model: str, api_key: str | None):
        import anthropic

        self.model = model
        self._sdk = anthropic
        self._client = anthropic.Anthropic(api_key=api_key, timeout=120, max_retries=3)

    def complete(self, system, user, schema, effort):
        a = self._sdk
        try:
            r = self._client.beta.messages.parse(
                model=self.model, max_tokens=16_000, system=system,
                messages=[{"role": "user", "content": user}],
                thinking={"type": "adaptive"}, output_config={"effort": effort}, output_format=schema,
                betas=["server-side-fallback-2026-07-01"], fallbacks="default",
            )
        except ValidationError as e:
            raise ProviderError("The model returned output that does not match the schema.") from e
        except (a.AuthenticationError, a.PermissionDeniedError, a.NotFoundError, a.BadRequestError) as e:
            raise ProviderConfigError(f"Anthropic rejected the request: {e.message}") from e
        except a.RateLimitError as e:
            raise ProviderError("Anthropic rate limit reached.") from e
        except a.APIStatusError as e:
            raise ProviderError(f"Anthropic returned {e.status_code}.") from e
        except a.APIConnectionError as e:
            raise ProviderError("Could not reach the Anthropic API.") from e
        if r.stop_reason != "end_turn" or r.parsed_output is None:
            raise ProviderError(f"The model stopped without usable output: {r.stop_reason}")
        return r.parsed_output, Usage(provider=self.name, model=r.model, input_tokens=r.usage.input_tokens, output_tokens=r.usage.output_tokens)


class OpenAICompatibleProvider(PromptedProvider):
    """OpenAI, or any server with the same chat completions API and JSON-schema output."""

    name = "openai"

    def __init__(self, model: str, api_key: str, base_url: str | None):
        import openai

        self.model = model
        self._sdk = openai
        self._client = openai.OpenAI(api_key=api_key, base_url=base_url or None, timeout=120, max_retries=3)

    def complete(self, system, user, schema, effort):
        o = self._sdk
        try:
            r = self._client.chat.completions.parse(
                model=self.model, response_format=schema,
                messages=[{"role": "system", "content": system}, {"role": "user", "content": user}],
            )
        except (ValidationError, o.LengthFinishReasonError, o.ContentFilterFinishReasonError) as e:
            raise ProviderError("The model returned output that does not match the schema.") from e
        except (o.AuthenticationError, o.PermissionDeniedError, o.NotFoundError, o.BadRequestError) as e:
            raise ProviderConfigError(f"The provider rejected the request: {e}") from e
        except o.APIError as e:
            raise ProviderError(f"Provider error: {type(e).__name__}") from e
        parsed = r.choices[0].message.parsed
        if parsed is None:
            raise ProviderError("The model refused or returned nothing.")
        u = r.usage
        return parsed, Usage(provider=self.name, model=r.model, input_tokens=u.prompt_tokens if u else 0, output_tokens=u.completion_tokens if u else 0)


class MockProvider:
    """Offline development only. Rule-based, understands a limited set of English phrasings."""

    name = "mock"
    model = "rules-v1"

    def _u(self):
        return Usage(provider=self.name, model=self.model)

    def extract(self, req):
        return heuristics.extract(req), self._u()

    def adjudicate(self, req):
        return heuristics.adjudicate(req), self._u()

    def plan(self, req):
        return heuristics.plan(req), self._u()

    def synthesize(self, req):
        return heuristics.synthesize(req), self._u()


DEFAULT_MODELS = {"anthropic": "claude-opus-5-6", "openai": ""}


def create_provider(provider: str | None = None, model: str | None = None, base_url: str | None = None, api_key: str | None = None) -> LlmProvider:
    from_env = provider is None
    provider = provider or os.getenv("LLM_PROVIDER") or "mock"
    if from_env:
        model = model or os.getenv("LLM_MODEL")
        base_url = base_url or os.getenv("LLM_BASE_URL")
        api_key = api_key or os.getenv({"anthropic": "ANTHROPIC_API_KEY", "openai": "OPENAI_API_KEY"}.get(provider, "LLM_API_KEY"))
    elif base_url:
        # A tenant-supplied URL would let the tenant aim this service at internal hosts.
        allowed = [u.strip().rstrip("/") for u in os.getenv("LLM_BASE_URL_ALLOWLIST", "").split(",") if u.strip()]
        if base_url.rstrip("/") not in allowed:
            raise ProviderConfigError("This base URL is not in LLM_BASE_URL_ALLOWLIST.")
    if provider == "mock":
        if os.getenv("NODE_ENV") == "production" and os.getenv("ALLOW_MOCK_LLM") != "true":
            raise ProviderConfigError("No LLM provider is configured. Set one in Settings or with LLM_PROVIDER.")
        return MockProvider()
    model = model or DEFAULT_MODELS.get(provider)
    if provider not in DEFAULT_MODELS:
        raise ProviderConfigError(f"Unknown LLM provider: {provider}")
    if not model:
        raise ProviderConfigError("Set a model name for this provider.")
    if not api_key:
        raise ProviderConfigError(f"No API key is configured for {provider}.")
    if provider == "anthropic":
        return AnthropicProvider(model, api_key)
    return OpenAICompatibleProvider(model, api_key, base_url)
