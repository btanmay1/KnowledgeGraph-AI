"""Rule-based stand-in for an LLM, for offline development. See lexicon.py for what it understands.

It reads sentences with a small grammar. It knows nothing about any dataset, and it misses
anything phrased in a way the grammar does not cover.
"""
from __future__ import annotations

import re
from collections import Counter, defaultdict

from .lexicon import (DATE_RE, LOC, MONTHS, ORG, PER, QUESTION_NOUNS, TRIGGERS, Trigger, t as make_trigger)
from .models import (AdjudicateRequest, Adjudication, Anchor, Attribute, Claim, Entity, Extraction, ExtractRequest,
                     Option, Pattern, Plan, PlanRequest, Relation, Synthesis, SynthesizeRequest, TimeScope, Variable)

_CAP = r"(?:[A-Z][A-Za-z0-9&-]*(?:['’](?!s\b)[A-Za-z]+)?|[A-Z]\.)"
NAME_RE = re.compile(rf"{_CAP}(?:(?:,?\s+(?:Inc|Ltd|LLC|Corp|Co|PLC|plc|GmbH|AG)\b\.?)|\s+(?:of\s+|for\s+|de\s+|van\s+|von\s+)?{_CAP}|\s+\d{{1,3}}(?![\d%,.]*\s?(?:%|percent|million|billion)|\d))*")
LEAD = set("The A An In On At By Since After Before When While As It Its Their He She They This That These Those Both However Meanwhile Under Until From During For Although Through Today Currently Later Following Because If And But Or Of To With Between Also Now Then Did Does Do Is Was Are Were Has Have How What Which Who Whom Whose Where Why Can Could Should Would Will List Show Find Name Give Tell Describe Compare Explain".split())
LEGAL = re.compile(r"\b(?:Inc|Ltd|LLC|Corp|Corporation|Company|Co|PLC|plc|GmbH|AG|Group|Holdings|Industries|Systems|Technologies|Labs|Laboratories|Bank|Partners|Capital|Ventures|Motors|Energy|Foundation|Institute|University|Agency|Ministry|Logistics|Materials|Robotics|Pharmaceuticals|Semiconductor|Semiconductors|Electronics)\b\.?")
ABBREV = re.compile(r"(?:\b(?:Mr|Mrs|Ms|Dr|Prof|St|vs|No|e\.g|i\.e|U\.S|U\.K)|\b[A-Z])\.$")
SOFT_ABBREV = re.compile(r"\b(?:Inc|Ltd|Corp|Co)\.$")
HYPOTHETICAL = re.compile(r"\b(?:may|might|could|would|plans? to|planned to|considering|intends? to|expected to|proposed|rumou?red|in talks|aims? to|hopes? to|if)\b", re.I)
NEGATION = re.compile(r"\b(?:did not|does not|do not|has not|have not|is not|was not|never|denied|denies|no longer|neither)\b", re.I)
FORMER = re.compile(r"\b(?:former|formerly|previously|once|used to|no longer|until)\b", re.I)
PRONOUN = re.compile(r"^(?:It|The company|The firm|The group|The business|The manufacturer|He|She|They)\b")


def sentences(text: str) -> list[tuple[int, int]]:
    out, start = [], 0
    for m in re.finditer(r"[.!?]+[\"”’)]*\s+|\n+", text):
        end = m.end() if "\n" in m[0] and not m[0].strip() else m.start() + len(m[0].rstrip())
        chunk = text[start:end].rstrip()
        nxt = text[m.end():m.end() + 12]
        if m[0].strip().startswith("."):
            if ABBREV.search(chunk) or not re.match(r"[\"“(]?[A-Z0-9]", nxt):
                continue
            if SOFT_ABBREV.search(chunk) and (re.match(r"\w+", nxt) or [""])[0] not in LEAD:
                continue
        if chunk.strip():
            s = start + len(text[start:end]) - len(text[start:end].lstrip())
            out.append((s, start + len(chunk)))
        start = m.end()
    if text[start:].strip():
        s = start + len(text[start:]) - len(text[start:].lstrip())
        out.append((s, len(text.rstrip())))
    return out


def names(sentence: str) -> list[tuple[int, int, str]]:
    out = []
    for m in NAME_RE.finditer(sentence):
        s, e = m.span()
        raw = m[0]
        while (w := re.match(r"([A-Za-z]+)\s+", raw)) and w[1] in LEAD:
            s += w.end()
            raw = raw[w.end():]
        if w := re.match(r"(?:CEO|CTO|CFO|COO|CIO|President|Chair(?:man|woman|person)?|Director)\s+(?:(?:of|for)\s+)?(?=[A-Z])", raw):
            s += w.end()
            raw = raw[w.end():]
        raw = raw.rstrip(",")
        if raw.endswith(".") and not re.search(r"\b(?:Inc|Ltd|Corp|Co|[A-Z])\.$", raw):
            raw = raw[:-1]
        if not raw or raw in LEAD or len(raw) < 2 or all(w.strip(",.") in MONTHS or w.isdigit() for w in raw.split()):
            continue
        if re.fullmatch(r"(?:CEO|CTO|CFO|COO|CIO|President|Chairman|Director|I|II|III|Q[1-4]|FY\d*)", raw):
            continue
        out.append((s, s + len(raw), raw))
    return out


def iso(d: str) -> str:
    if re.match(r"^\d{4}(-\d{2}){0,2}$", d):
        return d
    m = re.match(r"([A-Z][a-z]+)\s+(?:(\d{1,2}),?\s+)?(\d{4})", d)
    mo = MONTHS.index(m[1]) + 1
    return f"{m[3]}-{mo:02d}" + (f"-{int(m[2]):02d}" if m[2] else "")


def dates(region: str, lead: str) -> tuple[str | None, str | None]:
    D = f"({DATE_RE})"
    if m := re.search(rf"\b(?:from|between)\s+{D}\s+(?:to|until|through|and)\s+{D}", region, re.I):
        return iso(m[1]), iso(m[2])
    frm = to = None
    if m := re.search(rf"\b(?:until|through|till|ended in|up to)\s+{D}", region, re.I):
        to = iso(m[1])
    if m := re.search(rf"\b(?:since|from|in|on|as of|starting in|during)\s+(?:early\s+|late\s+|mid-)?{D}", region, re.I):
        if iso(m[1]) != to:
            frm = iso(m[1])
    if not frm and not to:
        if m := re.match(rf"\s*(?:In|On|Since|As of|During)\s+(?:early\s+|late\s+)?{D}", lead):
            frm = iso(m[1])
        elif m := re.match(rf"\s*Until\s+{D}", lead):
            to = iso(m[1])
    return frm, to


def guess_type(name: str, allowed: list[str]) -> str | None:
    if LEGAL.search(name):
        return ORG if ORG in allowed else None
    return None


def _custom(ontology) -> list[Trigger]:
    known = {x.type for x in TRIGGERS}
    out = []
    for r in ontology.relation_types:
        if r.name not in known and r.verb.strip():
            out.append(make_trigger(r.name, re.escape(r.verb.strip()), True, *(x[0] if x else "" for x in (r.source_types, r.target_types))))
    return out


def find_triggers(sentence: str, triggers: list[Trigger], ents) -> list[tuple[int, int, Trigger, re.Match]]:
    found = []
    for order, tr in enumerate(triggers):
        for m in tr.rx.finditer(sentence):
            s = m.start() + len(m[0]) - len(m[0].lstrip(" "))
            if any(a < m.end() and s < b for a, b, _ in ents):
                # allow a trigger to touch, never to swallow, a name
                continue
            found.append((s, m.end(), order, tr, m))
    found.sort(key=lambda f: (-(f[1] - f[0]), f[2]))
    kept = []
    for f in found:
        if all(f[1] <= k[0] or f[0] >= k[1] for k in kept):
            kept.append(f)
    return [(s, e, tr, m) for s, e, _, tr, m in sorted(kept, key=lambda k: k[0])]


RECORD_FIELDS = {
    "supplier": ("SUPPLIES_TO", "s"), "vendor": ("SUPPLIES_TO", "s"), "customer": ("SUPPLIES_TO", "t"), "buyer": ("SUPPLIES_TO", "t"),
    "employee": ("EMPLOYED_BY", "s"), "employer": ("EMPLOYED_BY", "t"),
    "acquirer": ("ACQUIRED", "s"), "target": ("ACQUIRED", "t"),
    "investor": ("INVESTED_IN", "s"), "investee": ("INVESTED_IN", "t"),
    "parent": ("OWNS", "s"), "parent company": ("OWNS", "s"), "subsidiary": ("OWNS", "t"),
    "manufacturer": ("MANUFACTURES", "s"), "product": ("MANUFACTURES", "t"),
    "headquarters": ("LOCATED_IN", "t"), "location": ("LOCATED_IN", "t"),
}
RECORD_TYPES = {"SUPPLIES_TO": (ORG, ORG), "EMPLOYED_BY": (PER, ORG), "ACQUIRED": (ORG, ORG), "INVESTED_IN": (ORG, ORG), "OWNS": (ORG, ORG), "MANUFACTURES": (ORG, "Product"), "LOCATED_IN": (ORG, LOC)}


def _record(line: str) -> list[tuple] | None:
    pairs = re.findall(r"(?:^|;\s)([A-Z][\w /()%-]{0,40}):\s([^;]+?)(?=;\s|\.?$)", line)
    if len(pairs) < 2:
        return None
    f = {k.lower(): v.strip() for k, v in pairs}
    ends: dict[str, dict] = defaultdict(dict)
    for k, v in f.items():
        if k in RECORD_FIELDS:
            typ, side = RECORD_FIELDS[k]
            ends[typ][side] = v
    subject = f.get("company") or f.get("name") or f.get("organization")
    for typ, e in ends.items():
        if "s" not in e and subject:
            e["s"] = subject
        elif "t" not in e and subject:
            e["t"] = subject
    attrs = []
    for k, key in (("item", "item"), ("component", "item"), ("goods", "item"), ("role", "role"), ("title", "role"), ("percentage", "percentage"), ("stake", "percentage"), ("amount", "amount")):
        if k in f:
            attrs.append((key, f[k].rstrip("% ")))
    def d(*ks):
        for k in ks:
            if k in f and re.fullmatch(DATE_RE, f[k]):
                return iso(f[k])
    frm, to = d("since", "start", "from", "date", "year", "valid from"), d("until", "end", "to", "valid to")
    return [(typ, e["s"], e["t"], attrs, frm, to) for typ, e in ends.items() if e.get("s") and e.get("t")]


def extract(req: ExtractRequest) -> Extraction:
    text = req.text
    allowed = req.ontology.entity_types
    rel_names = {r.name for r in req.ontology.relation_types}
    triggers = [x for x in TRIGGERS if x.type in rel_names] + _custom(req.ontology)
    types: dict[str, Counter] = defaultdict(Counter)
    aliases: dict[str, set[str]] = defaultdict(set)
    relations: list[Relation] = []
    seen_names: Counter = Counter()

    def vote(name, typ, w=1):
        if typ and typ in allowed:
            types[name][typ] += w

    spans = sentences(text)
    parsed = [(s, e, text[s:e]) for s, e in spans]
    prev_subject: tuple[str, int] | None = None  # name, start of the sentence that named it

    for s0, e0, sent in parsed:
        if (recs := _record(sent)) is not None:
            for typ, src, tgt, attrs, frm, to in recs:
                if typ not in rel_names:
                    continue
                st, tt = RECORD_TYPES[typ]
                vote(src, st, 3), vote(tgt, tt, 3)
                seen_names[src] += 1
                seen_names[tgt] += 1
                relations.append(Relation(source=src, target=tgt, type=typ, description="", evidence_quote=sent, confidence=0.9,
                                          valid_from=frm, valid_to=to, attributes=[Attribute(key=k, value=v) for k, v in attrs], negated=False))
            continue

        ents = names(sent)
        # "International Business Machines (IBM)" and "X, also known as Y"
        merged = []
        skip = set()
        for i, (a, b, n) in enumerate(ents):
            if i in skip:
                continue
            for j in range(i + 1, len(ents)):
                a2, b2, n2 = ents[j]
                gap = sent[b:a2]
                if re.fullmatch(r"\s*\((?:\"|“)?|,?\s+\(?(?:also known as|formerly known as|formerly|known as|doing business as|trading as|abbreviated as|or simply|or)\s+(?:\"|“)?", gap) and (gap.strip() != "(" or sent[b2:b2 + 2].lstrip("\"”").startswith(")")):
                    is_alias = "(" not in gap or re.search(r"known|formerly|trading|business", gap) or _looks_like_short_form(n, n2)
                    if is_alias:
                        aliases[n].add(n2)
                        skip.add(j)
                        tail = re.match(r"[\"”]?\)?,?", sent[b2:])
                        b = b2 + (tail.end() if tail else 0)
                        continue
                break
            merged.append((a, b, n))
        ents = merged
        for _, _, n in ents:
            seen_names[n] += 1
            vote(n, guess_type(n, allowed))

        subject_override = None
        if (pm := PRONOUN.match(sent)) and prev_subject:
            subject_override = (0, pm.end(), prev_subject[0])
        pool = ([subject_override] if subject_override else []) + ents
        trigs = find_triggers(sent, triggers, ents)
        last_subject = named_by_role = None
        for i, (ts, te, tr, m) in enumerate(trigs):
            left = [x for x in pool if x[1] <= ts]
            next_ts = trigs[i + 1][0] if i + 1 < len(trigs) else len(sent)
            right = [x for x in ents if x[0] >= te and x[0] < next_ts]
            if not left or not right:
                continue
            before = sent[left[-1][1]:ts]
            subj = left[-1]
            if last_subject and re.search(r"(?:^|\s)(?:and|but)(?:\s+(?:also|later|then))?\s*$", before):
                subj = last_subject
            elif before.strip() == "," and sent[ts] != "," and left[-1] is not named_by_role:
                # "X, a unit of Y, acquired Z": the subject is before the inserted phrase
                opening = sent.rfind(",", 0, left[-1][0])
                outer = [x for x in left if x[1] <= opening]
                if opening > 0 and outer:
                    subj = outer[-1]
            objs = [right[0]]
            for r in right[1:]:
                if re.fullmatch(r"\s*(?:,|and|,\s*and|&)\s*(?:the\s+)?", sent[objs[-1][1]:r[0]]):
                    objs.append(r)
                else:
                    break
            gap = sent[te:right[0][0]]
            limit = 25 if tr.adjacent else 60
            if len(gap) > limit or re.search(r"[;:]", gap) or (tr.adjacent and gap.strip()):
                continue
            window = sent[subj[1]:next_ts]
            if len(sent[subj[1]:ts]) > 160 or HYPOTHETICAL.search(sent[max(0, ts - 40):te]):
                continue
            negated = bool(NEGATION.search(sent[max(subj[1], ts - 40):te + 2])) and "no longer" not in window
            g = m.groupdict()
            frm, to = dates(sent[ts:next_ts], sent)
            if g.get("when"):
                frm = iso(g["when"])
            attrs = []
            item = (g.get("item") or g.get("item2") or "").strip()
            if item and not re.fullmatch(r"(?:the|its|a|an)", item):
                attrs.append(Attribute(key="item", value=re.sub(r"^(?:the|its|a|an|all|most of)\s+", "", item)))
            if g.get("role"):
                attrs.append(Attribute(key="role", value=g["role"]))
            elif tr.type == "EMPLOYED_BY" and (rm := re.search(r"\bas\s+(?:its\s+|the\s+|an?\s+)?((?:[a-z]+\s){0,3}(?:officer|director|president|engineer|scientist|chair\w*)|C[ETFOI]O)", sent[te:next_ts])):
                attrs.append(Attribute(key="role", value=rm[1]))
            if g.get("pct"):
                attrs.append(Attribute(key="percentage", value=g["pct"]))
            if am := (g.get("amount") or (re.search(r"\bfor\s+((?:US)?[$€£]\s?\d[\d.,]*(?:\s?(?:million|billion))?)", sent[te:next_ts]) or [None, None])[1]):
                attrs.append(Attribute(key="amount", value=am))
            past_state = tr.type in ("OWNS", "EMPLOYED_BY", "SUBSIDIARY_OF", "SUPPLIES_TO", "LOCATED_IN", "PART_OF", "PARTNERS_WITH", "WORKS_WITH", "MANUFACTURES")
            if past_state and not to and FORMER.search(sent[max(trigs[i - 1][1] if i else 0, ts - 25):te]):
                attrs.append(Attribute(key="status", value="former"))
            for o in objs:
                src, tgt = (subj, o) if tr.forward else (o, subj)
                if src[2] == tgt[2]:
                    continue
                if tr.type == "FOUNDED" and tr.forward and guess_type(src[2], allowed) == ORG:
                    vote(src[2], ORG)
                else:
                    vote(src[2], tr.source, 2)
                vote(tgt[2], tr.target, 2)
                # A pronoun needs its antecedent inside the quote, so the quote spans both sentences.
                q0 = prev_subject[1] if subj is subject_override and prev_subject else s0
                relations.append(Relation(source=src[2], target=tgt[2], type=tr.type, description="", evidence_quote=text[q0:e0],
                                          confidence=0.75 if q0 != s0 else 0.85, valid_from=frm, valid_to=to, attributes=attrs, negated=negated))
            last_subject = subj
            # "Fabrikam's CEO, John Smith, founded ...": the person carries the sentence on
            named_by_role = objs[0] if tr.adjacent else None
        if ents and not subject_override:
            prev_subject = (ents[0][2], s0)

    used = {r.source for r in relations} | {r.target for r in relations}
    entities = []
    for n in seen_names:
        if n not in used and not types[n]:
            continue
        typ = types[n].most_common(1)[0][0] if types[n] else ("Concept" if "Concept" in allowed else allowed[0])
        entities.append(Entity(name=n, type=typ, aliases=sorted(aliases[n]), description="", attributes=[], confidence=0.85 if n in used else 0.6))
    uniq = {(r.source, r.type, r.target, r.evidence_quote, r.valid_from): r for r in relations}
    return Extraction(entities=entities, relationships=list(uniq.values()))


def _looks_like_short_form(long: str, short: str) -> bool:
    letters = "".join(w[0] for w in long.split() if w[0].isupper())
    return short.replace(".", "").upper() in (letters.upper(), letters.upper()[:len(short)]) and len(short) >= 2 or short.lower() in long.lower()


def adjudicate(req: AdjudicateRequest) -> Adjudication:
    """Without a language model there is no basis for a judgement call, so it goes to a person."""
    return Adjudication(decision="unsure", confidence=0.5, reason="The rule-based development provider does not judge ambiguous matches.")


# --- questions -----------------------------------------------------------------

STOP = re.compile(r"\b(?:the|a|an|which|what|who|whom|that|is|are|was|were|has|have|did|does|do|company|companies|firm|organization|organisation|person|people|and|also|of|by|in|to|currently|now|today|all)\b", re.I)
FILLER = re.compile(r"^\s*(?:please\s+)?(?:can you\s+)?(?:tell me|show me|list|find|give me|name|identify)\s+", re.I)


def _question_entities(text: str, known: list[str]) -> list[tuple[int, int, str]]:
    out: list[tuple[int, int, str]] = []
    for k in sorted(known, key=len, reverse=True):
        for m in re.finditer(rf"(?<!\w){re.escape(k)}(?!\w)", text, re.I):
            if all(m.end() <= a or m.start() >= b for a, b, _ in out):
                out.append((m.start(), m.end(), m[0]))
    for a, b, n in names(text):
        if all(b <= x or a >= y for x, y, _ in out) and (a > 0 or " " in n):
            out.append((a, b, n))
    return sorted(out)


def plan(req: PlanRequest) -> Plan:
    text = FILLER.sub("", req.question.strip()).rstrip("?. ")
    ents = _question_entities(text, req.known_entities)
    # "Beta's parent company" -> "the parent company of Beta"
    for a, b, n in reversed(ents):
        if m := re.match(r"['’]s?\s+((?:[\w-]+\s+){0,3}?[\w-]+)(?=\s+(?:acquire|own|suppl|manufactur|headquarter|based|located|found|and|in|before|after|did|was|is|has)|\s*[,?]|$)", text[b:]):
            text = f"{text[:a]}the {m[1]} of {n}{text[b + m.end():]}"
    # "How many suppliers does Volt have" -> "how many suppliers of Volt"
    text = re.sub(r"\b((?:how many|what|which)\s+(?:[\w-]+\s+){1,2}?)(?:does|do|did)\s+(.+?)\s+have$", r"\1of \2", text, flags=re.I)
    ents = _question_entities(text, req.known_entities)
    low = text.lower()

    def build(intent, op, patterns=(), anchors=(), variables=(), answers=(), time=None, notes=""):
        return Plan(intent=intent, anchors=list(anchors), variables=list(variables), patterns=list(patterns), answer_vars=list(answers),
                    operation=op, time=time or TimeScope(mode="any", date=None), notes=notes)

    # How are A and B connected?
    if len(ents) >= 2 and re.search(r"\b(?:connected|connection|relationship between|related|relate|linked|link between|path (?:from|between)|associated)\b", low):
        return build("connection", "connect", anchors=[Anchor(var=f"e{i}", mention=n) for i, (_, _, n) in enumerate(ents[:2])], answers=[])

    # time scope
    time = TimeScope(mode="any", date=None)
    year = m[1] if (m := re.search(r"\b(?:in|during|as of|by|at the end of)\s+((?:19|20)\d{2})\b", text, re.I)) else None
    if re.search(r"\b(?:former|formerly|previously|previous|used to|historical(?:ly)?|past)\b", low):
        time = TimeScope(mode="historical", date=None)
    elif re.search(r"\b(?:currently|current|now|today|at present|still)\b", low):
        time = TimeScope(mode="current", date=None)
    transitive = bool(re.search(r"\b(?:indirectly|transitively|entire|whole|full)\b|\bchain\b", low))

    # Which has more suppliers, A or B? / Which was acquired first, A or B?
    cmp_count = re.search(r"\b(more|most|fewer|fewest|less)\s+([a-z]+)", low)
    cmp_date = re.search(r"\b(first|earlier|earliest|before|later|last|more recently)\b", low)
    cmp_value = re.search(r"\b(?:larger|bigger|smaller|greater|higher|largest)\s+(?:stake|share|percentage|interest)", low)
    if len(ents) >= 2 and re.search(r"\b(?:or|and|than|between)\b|,", text[ents[0][1]:ents[-1][0]]) and (cmp_count or cmp_date or cmp_value):
        phrase = None
        if cmp_count and (m := re.match(r"(supplier|vendor|customer|client|subsidiar|competitor|partner|employee|investor|founder|product)", cmp_count[2])):
            table = {"supplier": ("SUPPLIES_TO", "in"), "vendor": ("SUPPLIES_TO", "in"), "customer": ("SUPPLIES_TO", "out"), "client": ("SUPPLIES_TO", "out"),
                     "competitor": ("COMPETES_WITH", "out"), "partner": ("PARTNERS_WITH", "out"), "employee": ("EMPLOYED_BY", "in"),
                     "investor": ("INVESTED_IN", "in"), "founder": ("FOUNDED", "in"), "product": ("MANUFACTURES", "out")}
            opts = [table[m[1]]] if m[1] in table else [("OWNS", "out"), ("SUBSIDIARY_OF", "in"), ("ACQUIRED", "out")]
            phrase, op = opts, "compare_count"
        elif cmp_value and len(ents) == 3:
            holders = [e for e in ents if not re.search(r"\b(?:stake|share|percentage|interest)\s+(?:in|of)\s*$", text[:e[0]], re.I)]
            target = next((e for e in ents if e not in holders), None)
            if target and len(holders) == 2:
                return build("comparison", "compare_value",
                             [Pattern(id=f"p{i}", question=f"What share of {target[2]} does {h[2]} hold?", from_=f"h{i}", to="t", options=[Option(type="OWNS", direction="out")], transitive=False, year=None, qualifier=None, terminal_only=False) for i, h in enumerate(holders)],
                             [Anchor(var="h0", mention=holders[0][2]), Anchor(var="h1", mention=holders[1][2]), Anchor(var="t", mention=target[2])], [], ["h0", "h1"])
        elif cmp_date and len(ents) == 2:
            for rx, o in ((r"acquired|bought", ("ACQUIRED", "in")), (r"founded|established", ("FOUNDED", "in"))):
                if re.search(rx, low):
                    phrase, op = [o], "compare_date"
                    break
        if phrase:
            pair = ents[-2:]
            return build("comparison", op,
                         [Pattern(id=f"p{i}", question=f"{n}: {cmp_count[2] if op == 'compare_count' else 'date'}", from_=f"g{i}", to=f"x{i}",
                                  options=[Option(type=a, direction=b) for a, b in phrase], transitive=False, year=None, qualifier=None, terminal_only=False) for i, (_, _, n) in enumerate(pair)],
                         [Anchor(var=f"g{i}", mention=n) for i, (_, _, n) in enumerate(pair)],
                         [Variable(var=f"x{i}", label=cmp_count[2] if op == "compare_count" else "counterparty", entity_type=None) for i in range(2)], [f"x{i}" for i in range(2)])

    # Collect relation phrases in order. Each links what stands before it to what stands after it.
    links = []
    for rank, p in enumerate(QUESTION_NOUNS):
        for m in p.rx.finditer(text):
            links.append((m.start(), m.end(), -1, [Option(type=a, direction=d) for a, d in p.options], p.label, p.flags, m.groupdict().get("role"), "noun"))
    rel_names = {r.name for r in req.ontology.relation_types}
    for tr in [x for x in TRIGGERS if x.type in rel_names] + _custom(req.ontology):
        for m in tr.rx.finditer(text):
            g = m.groupdict()
            item = (g.get("item") or g.get("item2") or "").strip()
            qual = g.get("role") or (item if item and not re.fullmatch(r"(?:the |its |a )?(?:components?|parts?|goods|products?|materials?|items?|supplies|things)", item) else None)
            links.append((m.start() + len(m[0]) - len(m[0].lstrip(" ,")), m.end(), 0, [Option(type=tr.type, direction="out" if tr.forward else "in")], "", frozenset(), qual, "verb"))
    # "When did A acquire B?" and "What percentage of B does A own?" ask about a fact, not for an entity
    about_fact = bool(re.match(r"when\b", low))
    if m := re.match(r"(?:what|how much|which)\s+(?:percentage|percent|share|stake|proportion)?\s*(?:of|in)?\s*(.*?)\s+(?:does|do|did)\s+(.+?)\s+(own|hold|control|have)\b.*$", text, re.I):
        if re.search(r"\b(?:percentage|percent|share|stake|proportion|how much)\b", low) and len(ents) == 2:
            holder = next((n for a, _, n in ents if a >= m.start(2)), None)
            other = next((n for a, _, n in ents if a < m.start(2)), None)
            if holder and other:
                return build("lookup", "list", [Pattern(id="p0", question=f"What share of {other} does {holder} hold?", from_="e0", to="e1", options=[Option(type="OWNS", direction="out")], transitive=False, year=None, qualifier=None, terminal_only=False)],
                             [Anchor(var="e0", mention=holder), Anchor(var="e1", mention=other)], time=TimeScope(mode="as_of", date=year) if year else time)
    if about_fact:
        text = re.sub(r"^when\s+", "", text, flags=re.I)
        p = plan(PlanRequest(question=text, known_entities=[n for _, _, n in ents], ontology=req.ontology)) if ents else None
        if p and p.patterns:
            p.answer_vars, p.operation = [], "list"
            return p
    # bare location questions: "Where is X headquartered?"
    if re.match(r"where\b", low) and ents:
        return build("lookup", "list", [Pattern(id="p0", question=f"Where is {ents[0][2]} located?", from_="e0", to="x0", options=[Option(type="LOCATED_IN", direction="out")], transitive=False, year=None, qualifier=None, terminal_only=False)] if len(ents) == 1 and not any(l[7] == "noun" for l in links) else [],
                     [Anchor(var="e0", mention=ents[0][2])], [Variable(var="x0", label="location", entity_type=LOC)], ["x0"], time) if len(ents) == 1 and not any(l[7] == "noun" for l in links) else _nested_where(text, links, ents, build, time)
    return _chain(text, links, ents, build, time, year, transitive)


def _select(links, ents):
    links = [l for l in links if not any(a < l[1] and l[0] < b for a, b, _ in ents)]
    links.sort(key=lambda l: (l[2], -(l[1] - l[0])))  # noun phrases first, then the longest
    kept = []
    for l in links:
        if all(l[1] <= k[0] or l[0] >= k[1] for k in kept):
            kept.append(l)
    return sorted(kept, key=lambda l: l[0])


def _nested_where(text, links, ents, build, time):
    """Where is the parent company of X based? -> resolve the noun chain, then its location."""
    p = _chain(re.sub(r"^\s*where\s+(?:is|are|was)\s+", "what is ", re.sub(r"\s+(?:headquartered|located|based)\s*$", "", text), flags=re.I), None, None, build, time, None, False, known=[n for _, _, n in ents])
    if not p.patterns:
        return p
    src = p.answer_vars[0]
    p.patterns.append(Pattern(id=f"p{len(p.patterns)}", question="Where is it located?", from_=src, to="loc", options=[Option(type="LOCATED_IN", direction="out")], transitive=False, year=None, qualifier=None, terminal_only=False))
    p.variables.append(Variable(var="loc", label="location", entity_type=LOC))
    p.answer_vars = ["loc"]
    p.intent = "multi_hop"
    return p


def _chain(text, links, ents, build, time, year, transitive, known=None):
    if links is None:
        ents = _question_entities(text, known or [])
        links = []
        for p in QUESTION_NOUNS:
            for m in p.rx.finditer(text):
                links.append((m.start(), m.end(), -1, [Option(type=a, direction=d) for a, d in p.options], p.label, p.flags, m.groupdict().get("role"), "noun"))
        for tr in TRIGGERS:
            for m in tr.rx.finditer(text):
                links.append((m.start() + len(m[0]) - len(m[0].lstrip(" ,")), m.end(), 0, [Option(type=tr.type, direction="out" if tr.forward else "in")], "", frozenset(), m.groupdict().get("role"), "verb"))
    links = _select(links, ents)
    if not links or not ents:
        return build("open", "summarize", anchors=[Anchor(var=f"e{i}", mention=n) for i, (_, _, n) in enumerate(ents[:4])], time=time, notes="No relation phrase recognised.")

    anchors: dict[str, str] = {}
    variables: dict[str, Variable] = {}
    patterns: list[Pattern] = []

    def anchor(n):
        for v, m in anchors.items():
            if m == n:
                return v
        v = f"e{len(anchors)}"
        anchors[v] = n
        return v

    def variable(seg, hint=""):
        label = " ".join(STOP.sub(" ", re.sub(r"[^\w\s-]", " ", seg)).split())[:40] or hint or "entity"
        v = f"x{len(variables)}"
        person = re.search(r"\b(?:who|person|people|ceo|founder|executive)\b", f"{seg} {hint}", re.I)
        org = re.search(r"\b(?:compan(?:y|ies)|firms?|manufacturers?|suppliers?|organi[sz]ations?)\b", f"{seg} {hint}", re.I)
        variables[v] = Variable(var=v, label=label, entity_type=PER if person and not org and "who" not in seg.lower() else ORG if org else None)
        return v

    def inside(a, b):
        return [n for s, e, n in ents if s >= a and e <= b]

    first, last = links[0], links[-1]
    head = text[:first[0]]
    head_ents = inside(0, first[0])
    tail_ents = inside(last[1], len(text))
    aux = re.search(r"\b(?:did|does|do)\b", head, re.I)
    nodes: list[list[str]] = []
    exists = False

    if first[7] == "verb" and aux and head_ents:
        if not head[:aux.start()].strip():  # "Did A acquire B?"
            nodes.append([anchor(head_ents[0])])
            exists = bool(tail_ents) and len(links) == 1
            question_var = None if tail_ents else variable("", "answer")
        else:                              # "Which companies does A supply?"
            question_var = variable(head[:aux.start()])
            nodes.append([anchor(head_ents[0])])
    elif re.match(r"\s*(?:is|was|are|were|has)\b", head, re.I) and head_ents:   # "Is A owned by B?"
        nodes.append([anchor(head_ents[0])])
        question_var = None
        exists = True
    elif re.match(r"\s*(?:is|was)\b", text, re.I) is None and head_ents and not re.match(r"\s*(?:which|what|who|how many|list|all|the)\b", head, re.I):
        nodes.append([anchor(n) for n in head_ents])
        question_var = None
    else:
        nodes.append([variable(head, first[4])])
        question_var = nodes[0][0]

    def add(left, link, right, seg):
        for l in left:
            for r in right:
                tr = transitive or "transitive" in link[5]
                event = link[3][0].type in ("ACQUIRED", "FOUNDED", "INVESTED_IN") and len(link[3]) == 1
                ym = re.search(r"\b(?:in|during)\s+((?:19|20)\d{2})\b", seg)
                patterns.append(Pattern(id=f"p{len(patterns)}", question=" ".join(text[link[0]:link[1]].split()) + " " + (anchors.get(r) or variables[r].label if r in anchors or r in variables else ""),
                                        from_=l, to=r, options=link[3], transitive=tr, year=ym[1] if ym and event else None, qualifier=link[6], terminal_only="terminal" in link[5]))

    subject = nodes[0]
    left = nodes[0]
    for i, link in enumerate(links):
        end = links[i + 1][0] if i + 1 < len(links) else len(text)
        seg = text[link[1]:end]
        here = inside(link[1], end)
        conj = i + 1 < len(links) and re.search(r"\b(?:and|but)(?:\s+(?:also|is|was|has|are))*\s*$", seg.strip(), re.I)
        if here:
            right = [anchor(n) for n in here]
        elif i + 1 == len(links):
            if question_var and question_var not in left and first[7] == "verb" and aux:
                right = [question_var]
            else:
                right = [variable(seg, "entity")]
                if link[3][0].type == "LOCATED_IN" or i == 0:
                    question_var = question_var or right[0]
        else:
            right = [variable(seg, links[i + 1][4])]
        add(left, link, right, seg)
        left = subject if conj else right
    if len(patterns) > 8:
        return build("open", "summarize", notes="The question has too many parts.")

    answers = [question_var] if question_var else []
    state = any(o.type not in ("ACQUIRED", "FOUNDED", "INVESTED_IN") for p in patterns for o in p.options)
    if year and not any(p.year for p in patterns):
        if state:
            time = TimeScope(mode="as_of", date=year)
        else:
            patterns[0].year = year
    op = "exists" if exists or not answers else "count" if re.match(r"\s*how many\b", text, re.I) else "list"
    intent = "dependency" if any(p.transitive for p in patterns) else "temporal" if time.mode != "any" or any(p.year for p in patterns) else "multi_hop" if len(patterns) > 1 else "lookup"
    return build(intent, op, patterns, [Anchor(var=v, mention=m) for v, m in anchors.items()], variables.values(), answers, time)


def synthesize(req: SynthesizeRequest) -> Synthesis:
    """Extractive only: quotes the sentences that overlap the question most."""
    words = {w for w in re.findall(r"[a-z0-9]{4,}", req.question.lower())} - {"what", "which", "does", "have", "with", "that", "this", "from", "about", "were", "when", "where", "said", "tell"}
    if not words:
        return Synthesis(sufficient=False, answer="", claims=[], missing="The question has no searchable terms.")
    scored = []
    for e in req.evidence:
        for s, t in sentences(e.text):
            sent = e.text[s:t]
            hit = {w for w in words if w[:6] in sent.lower()}
            scored.append((len(hit) / len(words), sent, e.id))
    scored.sort(key=lambda x: -x[0])
    top = [x for x in scored if x[0] >= 0.5][:3]
    if not top:
        return Synthesis(sufficient=False, answer="", claims=[], missing="No retrieved passage addresses the question.")
    return Synthesis(sufficient=True, answer=" ".join(dict.fromkeys(x[1] for x in top)), missing="",
                     claims=[Claim(text=s, kind="stated", evidence_ids=[i]) for _, s, i in {x[1]: x for x in top}.values()])
