"""Wire contracts. They mirror packages/shared/src/contracts.ts, which validates them again."""
from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field

BlockKind = Literal["heading", "paragraph", "list_item", "table_row", "code"]


class Block(BaseModel):
    kind: BlockKind
    text: str
    page: int | None = None
    level: int | None = None


class ParseResult(BaseModel):
    title: str | None = None
    blocks: list[Block]
    page_count: int | None = None
    metadata: dict = Field(default_factory=dict)
    warnings: list[str] = Field(default_factory=list)


class RelationTypeIn(BaseModel):
    name: str
    description: str
    verb: str
    symmetric: bool = False
    source_types: list[str] = []
    target_types: list[str] = []


class OntologyIn(BaseModel):
    entity_types: list[str]
    relation_types: list[RelationTypeIn]


class ExtractRequest(BaseModel):
    text: str = Field(max_length=40_000)
    section: str | None = None
    document_title: str = ""
    document_date: str | None = None
    ontology: OntologyIn


class Attribute(BaseModel):
    key: str
    value: str


# Structured-output schemas avoid free-form maps, which strict JSON schema cannot express.
class Entity(BaseModel):
    name: str
    type: str
    aliases: list[str]
    description: str
    attributes: list[Attribute]
    confidence: float


class Relation(BaseModel):
    source: str
    target: str
    type: str
    description: str
    evidence_quote: str
    confidence: float
    valid_from: str | None
    valid_to: str | None
    attributes: list[Attribute]
    negated: bool


class Extraction(BaseModel):
    entities: list[Entity]
    relationships: list[Relation]


class Side(BaseModel):
    name: str
    type: str
    context: list[str]


class AdjudicateRequest(BaseModel):
    a: Side
    b: Side


class Adjudication(BaseModel):
    decision: Literal["same", "different", "unsure"]
    confidence: float
    reason: str


class PlanRequest(BaseModel):
    question: str = Field(max_length=2000)
    known_entities: list[str] = []
    ontology: OntologyIn


class Option(BaseModel):
    type: str
    direction: Literal["out", "in"]


class Anchor(BaseModel):
    var: str
    mention: str


class Variable(BaseModel):
    var: str
    label: str
    entity_type: str | None


class Pattern(BaseModel):
    id: str
    question: str
    from_: str = Field(alias="from")
    to: str
    options: list[Option]
    transitive: bool
    year: str | None
    qualifier: str | None
    terminal_only: bool

    model_config = {"populate_by_name": True}


class TimeScope(BaseModel):
    mode: Literal["any", "current", "historical", "as_of"]
    date: str | None


class Plan(BaseModel):
    intent: Literal["multi_hop", "lookup", "comparison", "connection", "temporal", "dependency", "open"]
    anchors: list[Anchor]
    variables: list[Variable]
    patterns: list[Pattern]
    answer_vars: list[str]
    operation: Literal["list", "count", "compare_count", "compare_date", "compare_value", "exists", "connect", "summarize"]
    time: TimeScope
    notes: str


class EvidenceIn(BaseModel):
    id: str
    text: str
    source: str


class SynthesizeRequest(BaseModel):
    question: str
    findings: list[str]
    evidence: list[EvidenceIn]


class Claim(BaseModel):
    text: str
    kind: Literal["stated", "inferred", "hypothesis", "conflicting", "unsupported"]
    evidence_ids: list[str]


class Synthesis(BaseModel):
    sufficient: bool
    answer: str
    claims: list[Claim]
    missing: str


class EmbedRequest(BaseModel):
    texts: list[str] = Field(max_length=512)
    kind: Literal["document", "query"] = "document"


class Usage(BaseModel):
    provider: str
    model: str
    input_tokens: int = 0
    output_tokens: int = 0
