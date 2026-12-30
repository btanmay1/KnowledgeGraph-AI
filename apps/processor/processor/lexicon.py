"""Phrases the rule-based mock provider understands. General English business phrasing, no dataset terms."""
from __future__ import annotations

import re
from dataclasses import dataclass

MONTHS = "January February March April May June July August September October November December".split()
MONTH_RE = "|".join(MONTHS)
DATE_RE = rf"(?:(?:{MONTH_RE})\s+\d{{1,2}},?\s+(?:19|20)\d{{2}}|(?:{MONTH_RE})\s+(?:19|20)\d{{2}}|(?:19|20)\d{{2}}-\d{{2}}(?:-\d{{2}})?|(?:19|20)\d{{2}})"

ROLE = (r"(?:(?:co-)?founder and (?:CEO|chief executive(?: officer)?)|chief (?:\w+ ){1,2}officer|chief executive|chief scientist|chief engineer|"
        r"CEO|CTO|CFO|COO|CIO|president|chair(?:man|woman|person)?|managing director|executive director|(?:senior |executive )?vice president(?: of [a-z]+)?|"
        r"head of [a-z]+(?: [a-z]+)?|director(?: of [a-z]+(?: [a-z]+)?)?|general counsel|(?:lead |senior |principal )?(?:engineer|scientist|architect|analyst|researcher))")
_BE = r"(?:(?:is|was|are|were|has been|had been|been|became|remains)\s+)?"
_ADV = r"(?:(?:also|currently|now|then|later|subsequently|previously|formerly|still|once|reportedly|successfully)\s+)*"
_ITEM = r"(?P<item>(?:[a-z][\w-]*\s+){1,6}?)"
_AMOUNT = r"(?P<amount>(?:US)?[$€£]\s?\d[\d.,]*(?:\s?(?:million|billion|thousand|[MBK]))?)"
_PCT = r"(?P<pct>\d{1,3}(?:\.\d+)?)\s?(?:%|percent|per cent)"


@dataclass(frozen=True)
class Trigger:
    type: str
    rx: re.Pattern
    forward: bool = True      # the entity on the left is the source
    source: str = ""          # expected entity types, used to type unknown names
    target: str = ""
    adjacent: bool = False    # the right-hand entity must follow immediately


def t(type_, rx, forward=True, source="", target="", adjacent=False):
    start = "" if rx.startswith("['’]") else r"(?<![\w-])"  # a possessive touches the name before it
    return Trigger(type_, re.compile(rf"{start}(?:{rx})(?![\w-])", re.I), forward, source, target, adjacent)


ORG, PER, LOC, PRD, TEC = "Organization", "Person", "Location", "Product", "Technology"

# Order matters: where two overlap, the longer match wins, then the earlier entry.
TRIGGERS: list[Trigger] = [
    # supply
    t("SUPPLIES_TO", rf"{_ADV}(?:supplies|supplied|supply|provides|provided|provide|sells|sold|sell|delivers|delivered|deliver|ships|shipped|ship)\s+{_ITEM}to", True, ORG, ORG),
    t("SUPPLIES_TO", rf"{_ADV}(?:manufactures|manufactured|manufacture|produces|produced|produce|makes|made|make|builds|built|build)\s+{_ITEM}for", True, ORG, ORG),
    t("SUPPLIES_TO", rf"(?:supplying|providing|selling|delivering|shipping)\s+(?:{_ITEM})?to", True, ORG, ORG),
    t("SUPPLIES_TO", rf"(?:manufacturing|producing|making|building)\s+{_ITEM}for", True, ORG, ORG),
    t("SUPPLIES_TO", rf"{_BE}{_ADV}(?:an?|the)\s+(?:\w+\s+){{0,2}}supplier\s+(?:of\s+{_ITEM.replace('item', 'item2')})?to", True, ORG, ORG),
    t("SUPPLIES_TO", rf"{_ADV}(?:supplies|supplied|supply)", True, ORG, ORG),
    t("SUPPLIES_TO", rf"{_BE}{_ADV}supplied(?:\s+with\s+{_ITEM})?\s*by", False, ORG, ORG),
    t("SUPPLIES_TO", rf"{_ADV}(?:sources|sourced|source|buys|bought|buy|purchases|purchased|purchase|obtains|obtained|procures|procured)\s+(?:its\s+|all\s+)*{_ITEM}from", False, ORG, ORG),
    # ownership
    t("ACQUIRED", rf"{_ADV}(?:has\s+|had\s+|have\s+)?{_ADV}(?:acquired|acquires|acquire|bought|purchased|took over)", True, ORG, ORG),
    t("ACQUIRED", r"completed\s+(?:its|the)\s+(?:acquisition|purchase|takeover)\s+of", True, ORG, ORG),
    t("ACQUIRED", r"['’]s\s+(?:(?:19|20)\d{2}\s+)?(?:acquisition|purchase|takeover)\s+of", True, ORG, ORG),
    t("ACQUIRED", rf"{_BE}{_ADV}(?:acquired|bought|purchased|taken over)\s+by", False, ORG, ORG),
    t("OWNS", rf"{_ADV}(?:owns|owned|own|holds|held|hold|controls|controlled|control)\s+{_PCT}\s+(?:of(?:\s+the\s+shares\s+(?:in|of))?|stake\s+in|interest\s+in)", True, ORG, ORG),
    t("OWNS", rf"{_ADV}(?:owns|owned|own|holds|held|hold|has|had|raised its)\s+(?:an?\s+|its\s+)?(?:{_PCT}\s+)?(?:\w+\s+)?(?:stake|share|interest|shareholding)\s+(?:in|of)", True, ORG, ORG),
    t("OWNS", rf"{_ADV}(?:owns|owned|own|controls|controlled|control)(?:\s+all\s+of)?", True, ORG, ORG),
    t("OWNS", rf"{_BE}{_ADV}(?:(?:majority|wholly|jointly|partly)[- ])?(?:owned|controlled)\s+by", False, ORG, ORG),
    t("OWNS", rf"{_BE}{_ADV}the\s+(?:parent(?:\s+company)?|owner|majority\s+shareholder)\s+of", True, ORG, ORG),
    t("SUBSIDIARY_OF", rf"{_BE}{_ADV}an?\s+(?:[\w-]+\s+){{0,2}}subsidiary\s+of", True, ORG, ORG),
    t("SUBSIDIARY_OF", r"['’]s\s+(?:\w+\s+)?subsidiary,?", False, ORG, ORG, True),
    t("INVESTED_IN", rf"{_ADV}(?:invested|invests|invest)\s+(?:{_AMOUNT}\s+)?in", True, ORG, ORG),
    t("INVESTED_IN", rf"{_BE}{_ADV}backed\s+by", False, ORG, ORG),
    # people
    t("FOUNDED", rf"{_ADV}(?:co-?founded|founded|established)", True, PER, ORG),
    t("FOUNDED", rf"{_BE}{_ADV}(?:co-?founded|founded|established)(?:\s+in\s+(?P<when>{DATE_RE}))?\s+by", False, PER, ORG),
    t("EMPLOYED_BY", rf"(?:,|{_BE}{_ADV}|(?:serves|served|has served)\s+|(?:was|is)\s+(?:appointed|named)\s+)\s*(?:as\s+)?(?:the\s+|an?\s+)?(?P<former>former\s+)?(?P<role>{ROLE})\s+(?:of|at|for)", True, PER, ORG),
    t("EMPLOYED_BY", rf"{_BE}{_ADV}(?:works\s+(?:for|at)|worked\s+(?:for|at)|work\s+(?:for|at)|joined|employed\s+by|leads|led|heads|headed)", True, PER, ORG),
    t("EMPLOYED_BY", rf"['’]s\s+(?P<former>former\s+)?(?P<role>{ROLE}),?", False, PER, ORG, True),
    t("EMPLOYED_BY", rf"{_ADV}(?:appointed|hired|named)", False, PER, ORG),
    # places
    t("LOCATED_IN", rf"{_BE}{_ADV}(?:headquartered|located|based|situated)\s+(?:in|at|near)", True, ORG, LOC),
    t("LOCATED_IN", r"(?:has|had|moved)\s+its\s+(?:headquarters|head\s+office)\s+(?:in|to)", True, ORG, LOC),
    # products
    t("MANUFACTURES", rf"{_ADV}(?:manufactures|manufactured|manufacture|produces|produced|produce|makes|builds|assembles)(?:\s+the)?", True, ORG, PRD),
    t("MANUFACTURES", rf"{_BE}{_ADV}(?:manufactured|produced|made|built|assembled)\s+by", False, ORG, PRD),
    t("CREATED_BY", rf"{_BE}{_ADV}(?:created|developed|designed|invented|written|authored)\s+by", True, PRD, ORG),
    t("CREATED_BY", rf"{_ADV}(?:created|developed|designed|invented|launched|released)(?:\s+the)?", False, PRD, ORG),
    t("DEPENDS_ON", rf"{_ADV}(?:depends|depended|depend|relies|relied|rely|runs|run)\s+(?:\w+ly\s+)?(?:up)?on", True, PRD, TEC),
    t("DEPENDS_ON", rf"{_BE}{_ADV}(?:built|based)\s+on", True, PRD, TEC),
    # peers
    t("PARTNERS_WITH", rf"{_ADV}(?:partners|partnered|partner)\s+with", True, ORG, ORG),
    t("PARTNERS_WITH", r"(?:formed|entered(?:\s+into)?|signed|announced|has)\s+an?\s+(?:\w+\s+){0,3}(?:partnership|alliance|joint\s+venture)\s+with", True, ORG, ORG),
    t("COMPETES_WITH", rf"{_ADV}(?:competes|competed|compete)\s+(?:\w+\s+)?with", True, ORG, ORG),
    t("COMPETES_WITH", rf"{_BE}{_ADV}an?\s+(?:\w+\s+)?(?:competitor|rival)\s+(?:of|to)", True, ORG, ORG),
    t("WORKS_WITH", rf"{_ADV}(?:works|worked|work|collaborates|collaborated|collaborate)\s+(?:closely\s+)?with", True, ORG, ORG),
    t("PART_OF", rf"{_BE}{_ADV}(?:an?\s+)?(?:\w+\s+)?(?:part|division|member|component|unit)\s+of", True, "", ""),
    t("PART_OF", r"belongs\s+to|belonged\s+to|belong\s+to", True, "", ""),
    t("RELATED_TO", rf"{_BE}{_ADV}(?:related|linked|associated|connected)\s+(?:to|with)", True, "", ""),
]

# Noun phrases that only make sense in questions: "the parent company of X".
_P = r"(?:the\s+)?(?:\w+\s+)?"
PARENT = (("OWNS", "out"), ("SUBSIDIARY_OF", "in"), ("ACQUIRED", "out"))
CHILD = tuple((n, "in" if d == "out" else "out") for n, d in PARENT)


@dataclass(frozen=True)
class QuestionPhrase:
    rx: re.Pattern
    options: tuple            # (type, direction) as seen from the left-hand variable
    label: str
    flags: frozenset = frozenset()


def q(rx, options, label, *flags):
    return QuestionPhrase(re.compile(rf"(?<![\w-])(?:{rx})(?![\w-])", re.I), tuple(options), label, frozenset(flags))


QUESTION_NOUNS = [
    q(r"ultimate\s+(?:parent(?:\s+company)?|owner)\s+of", PARENT, "ultimate parent", "transitive", "terminal"),
    q(r"(?:parent(?:\s+compan(?:y|ies))?|owners?|controlling\s+company)\s+of", PARENT, "parent company"),
    q(r"(?:direct\s+and\s+indirect|indirect|all)\s+subsidiaries\s+of", CHILD, "subsidiary", "transitive"),
    q(r"subsidiar(?:y|ies)\s+of", CHILD, "subsidiary"),
    q(r"(?:acquirers?|buyers?)\s+of", (("ACQUIRED", "out"),), "acquirer"),
    q(r"(?:suppliers?|vendors?)\s+(?:of|to|for)", (("SUPPLIES_TO", "out"),), "supplier"),
    q(r"(?:customers?|clients?)\s+of", (("SUPPLIES_TO", "in"),), "customer"),
    q(r"founders?\s+of", (("FOUNDED", "out"),), "founder"),
    q(r"(?:competitors?|rivals?)\s+(?:of|to)", (("COMPETES_WITH", "out"),), "competitor"),
    q(r"partners?\s+of", (("PARTNERS_WITH", "out"),), "partner"),
    q(r"(?:investors?\s+in|backers?\s+of)", (("INVESTED_IN", "out"),), "investor"),
    q(r"(?:manufacturers?|makers?|producers?)\s+of", (("MANUFACTURES", "out"),), "manufacturer"),
    q(r"(?:creators?|developers?|authors?)\s+of", (("CREATED_BY", "in"),), "creator"),
    q(r"(?:headquarters|location|head\s+office|home\s+city)\s+of", (("LOCATED_IN", "in"),), "location"),
    q(r"(?:employees?|staff|people)\s+(?:of|at)", (("EMPLOYED_BY", "out"),), "employee"),
    q(rf"(?P<role>{ROLE})\s+(?:of|at)", (("EMPLOYED_BY", "out"),), "person"),
]
