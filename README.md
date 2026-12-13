# Skinest

Skinest helps people in India build a skincare routine from a browser-based skin scan, their daily habits, and products available locally.

**[Open the live Skinest app →](https://skiinest.vercel.app/)**

## Try a skin analysis

1. Choose **Analyse My Skin** on the home page and follow the account prompts.
2. Use your camera for a scan, or enter your skin concerns manually. For camera scans, the browser processes the frame locally and sends structured predictions to the API.
3. Answer the lifestyle questionnaire. Skinest uses your answers and scan results to suggest products from Nykaa, Minimalist, and Dermaco.
4. Open your roadmap to see your morning and evening routine. Return to your history and progress views to compare scans over time.

Dermatologists have a separate case-review queue. Administrators manage the product catalogue and platform analytics.

## Run locally with Docker

Install Docker with Compose v2. From a terminal, clone the repository and create the local configuration file.

```sh
git clone https://github.com/kritikamandale/Skinest.git
cd Skinest
cp .env.example .env.local
```

In PowerShell, use `Copy-Item .env.example .env.local` for the copy step. In `.env.local`, set `POSTGRES_PASSWORD` and `REDIS_PASSWORD`, and generate separate random values for `SECRET_KEY`, `JWT_SECRET_KEY`, and `NEXTAUTH_SECRET`.

```sh
docker compose --env-file .env.local -f infrastructure/docker-compose.yml up --build
```

Compose starts PostgreSQL, Redis, the API, the web app, and Nginx. The API runs its Alembic migrations on startup. Open the [local web app](http://localhost:3000) or explore the endpoints in the [local API docs](http://localhost:8000/docs).

## Develop outside Docker

To run the web app and API directly, use Node.js 20+, pnpm 9.12.3, and Python 3.11. The commands below start only PostgreSQL and Redis in Docker. Run them from the repository root after configuring `.env.local` as above.

```sh
pnpm install
cp .env.local.example apps/web/.env.local
cp apps/api/.env.example apps/api/.env
docker compose --env-file .env.local -f infrastructure/docker-compose.yml up -d postgres redis
```

Set `NEXTAUTH_SECRET` in `apps/web/.env.local`. In `apps/api/.env`, set the API secrets and update `DATABASE_URL` and `REDIS_URL` to match the database name, username, and passwords in the root configuration.

In one terminal, start the API. On Windows, activate the virtual environment with `.\.venv\Scripts\Activate.ps1` in place of the `source` command.

```sh
cd apps/api
python -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
alembic upgrade head
python -m uvicorn app.main:app --reload --port 8000
```

In a second terminal, start the web app from the repository root.

```sh
pnpm --filter @skin-analysis/web dev
```

## Repository guide

| Directory | What lives there |
| --- | --- |
| [apps/web](apps/web) | Next.js and TypeScript interface, browser-based scan, and progress views |
| [apps/api](apps/api) | FastAPI endpoints, recommendation logic, SQLAlchemy models, and Alembic migrations |
| [packages/shared-types](packages/shared-types) | Shared TypeScript types |
| [infrastructure](infrastructure) | Docker Compose services and Nginx configuration |

For implementation details, read the [architecture overview](docs/ARCHITECTURE.md), [API reference](docs/API.md), or [scan data and privacy guide](docs/DATA_PRIVACY.md).

### Development checks

| Check | Command | Run from |
| --- | --- | --- |
| TypeScript | `pnpm type-check` | Repository root |
| Lint | `pnpm lint` | Repository root |
| Web unit tests | `pnpm test` | Repository root |
| Browser tests | `pnpm test:e2e` | Repository root |
| API tests | `python -m pytest` | `apps/api`, with the virtual environment active |
