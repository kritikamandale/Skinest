# AI Skin Analysis Platform

A skin analysis and product recommendation platform for Indian users. The browser analyzes a camera frame, the user supplies lifestyle context, and the recommendation service selects catalogue products from **Nykaa**, **Minimalist**, and **Dermaco**.

---

## Architecture Overview

```
skin-analysis-platform/
├── apps/
│   ├── web/          Next.js 15 (App Router) — frontend
│   └── api/          FastAPI (Python 3.11) — backend
├── packages/
│   └── shared-types/ Shared TypeScript types
├── infrastructure/   Docker Compose + Nginx configs
└── docs/             Architecture, API, and privacy docs
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full data-flow diagram.

---

## Prerequisites

| Tool | Version |
|------|---------|
| Node.js | ≥ 20.x |
| pnpm | ≥ 9.x |
| Python | 3.11.x |
| Docker | ≥ 26.x |
| Docker Compose | ≥ 2.x |

---

## Quick Start (Development)

### 1. Clone & install

```bash
git clone <repo-url> skin-analysis-platform
cd skin-analysis-platform

# Install JS deps (monorepo via pnpm workspaces)
pnpm install

# Install Python deps
cd apps/api
python -m venv .venv
source .venv/bin/activate        # Windows: .venv\Scripts\activate
pip install -r requirements.txt
cd ../..
```

### 2. Configure environment

```bash
cp .env.example .env.local
cp apps/api/.env.example apps/api/.env
cp .env.local.example apps/web/.env.local
```

Set the PostgreSQL and Redis passwords in the root `.env.local`. In `apps/api/.env`, set `DATABASE_URL` and `REDIS_URL` to match those local services, including the database name. Set `NEXTAUTH_SECRET` for the web app and Compose.

### 3. Start infrastructure (Postgres + Redis)

```bash
cd infrastructure
docker compose --env-file ../.env.local up postgres redis -d
cd ..
```

### 4. Run database migrations

```bash
cd apps/api
alembic upgrade head
cd ../..
```

### 5. Start development servers

```bash
# In one terminal, from the repository root
pnpm --filter @skin-analysis/web dev      # http://localhost:3000

# In a second terminal with the API virtual environment active
cd apps/api
python -m uvicorn app.main:app --reload --port 8000
```

### 6. Full Docker stack

```bash
cd infrastructure
docker compose --env-file ../.env.local up --build
```

Nginx reverse-proxies everything through `http://localhost:80`.

---

## Useful Commands

```bash
# Type checking
pnpm type-check

# Linting
pnpm lint

# Unit tests
pnpm test

# E2E tests (Playwright)
pnpm test:e2e

# Python tests
cd apps/api && pytest

# Generate new DB migration
cd apps/api && alembic revision --autogenerate -m "description"
```

---

## Stakeholder Roles

| Role | Access |
|------|--------|
| **User** | Camera scan, questionnaire, results, roadmap, progress |
| **Dermatologist** | Review queue, case approval/rejection |
| **Admin** | Full platform control, product management, analytics |

---

## Image Privacy

The browser processes camera frames locally. The scan API receives structured predictions or manual selections and stores the scan record in PostgreSQL.

See [the data privacy documentation](docs/DATA_PRIVACY.md) for the data flow.

---

## Tech Stack

- **Frontend**: Next.js 15, TypeScript, Tailwind CSS, shadcn/ui, Framer Motion
- **Backend**: FastAPI, Pydantic v2, SQLAlchemy 2.0
- **AI/ML**: TensorFlow.js (in-browser), scikit-learn + OpenCV (server), Groq LLM API (recommendations)
- **Databases**: PostgreSQL 15, Redis 7, Pinecone (vectors)
- **Auth**: NextAuth.js v5 (JWT + refresh token rotation)
- **Storage**: AWS S3 (ephemeral — Mumbai region)
- **Deployment**: Docker Compose (dev), Vercel (frontend), Railway/Render (backend)
- **Testing**: Vitest, Pytest, Playwright
- **Monitoring**: Sentry, PostHog

---

## Documentation

- [Architecture & Data Flow](docs/ARCHITECTURE.md)
- [API Reference](docs/API.md)
- [Data Privacy & Compliance](docs/DATA_PRIVACY.md)
