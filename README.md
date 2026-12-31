# KnowledgeGraph-AI

**Turns scattered documents into a connected map of facts, then answers questions no single document can.**

![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat-square) ![Python](https://img.shields.io/badge/Python-3776AB?style=flat-square) ![Neo4j](https://img.shields.io/badge/Neo4j-4581C3?style=flat-square) ![PostgreSQL](https://img.shields.io/badge/PostgreSQL-4169E1?style=flat-square) ![Redis](https://img.shields.io/badge/Redis-DC382D?style=flat-square)

## See it in one example

> **Question:** *Which company acquired the parent company of the manufacturer supplying components to Teledon Aerospace?*

<p align="center"><img src="docs/diagrams/see-it-in-one-example.png" alt="See it in one example: Teledon Aerospace, Corvane Components, Meridian Systems, Halden Group, 1, 2, 3" width="784"></p>

> **Answer:** Halden Group. Each arrow is a fact from a different passage, and each number points to the exact source text.

## How it works

<p align="center"><img src="docs/diagrams/how-it-works.png" alt="How it works: PDF, Word, web, CSV, Markdown, Extract entities and relationships, Merge duplicates, Neo4j graph, Vector and keyword index, Question, Hybrid search, Walk the graph step by step, Answer with citations" width="784"></p>

The path is found by code that walks the graph, not guessed by a language model. If a link is missing, the answer says which one.

## What is in this repo

> 🚧 **Phase 1: the engine.** The web app, public API and Docker setup are not in this repo yet.

| | |
|---|---|
| 📥 **Processor** (Python) | Reads documents and pulls out entities and relationships |
| ⚙️ **Worker** (TypeScript) | Runs each document through the pipeline, step by step |
| 🕸️ **Graph engine** | Merges duplicates and builds the Neo4j graph |
| 🧭 **Reasoning engine** | Plans the question, walks the graph, writes the cited answer |

## Try the processor

Needs Python 3.12+ and [uv](https://docs.astral.sh/uv/).

```bash
git clone https://github.com/btanmay1/KnowledgeGraph-AI.git
cd KnowledgeGraph-AI/apps/processor
uv sync
uv run uvicorn processor.main:app --port 8000
```

📄 [Architecture](docs/ARCHITECTURE.md) · [Database](docs/DATABASE.md) · [Graph schema](docs/GRAPH_SCHEMA.md)
