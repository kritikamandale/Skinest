"""Alembic environment — async SQLAlchemy 2.0."""

import asyncio
from logging.config import fileConfig

from alembic import context

# Import all models so Alembic detects them
from app.models import User, SkinScan, Recommendation, Product  # noqa: F401
from app.core.config import settings
# Reuse the app's engine so migrations get the same async-driver coercion and
# PgBouncer-safe connect_args (statement_cache_size=0, unique prepared-statement
# names). Building a fresh engine here would fall back to psycopg2 and/or break
# on the Supabase transaction pooler.
# Use the privileged (schema-owner) engine for DDL. The runtime `engine` may be
# a least-privilege role that cannot alter the schema.
from app.core.database import Base, migration_engine as app_engine

config = context.config
if config.config_file_name is not None:
    fileConfig(config.config_file_name)

target_metadata = Base.metadata


def run_migrations_offline() -> None:
    context.configure(
        url=str(settings.database_url),
        target_metadata=target_metadata,
        literal_binds=True,
        dialect_opts={"paramstyle": "named"},
    )
    with context.begin_transaction():
        context.run_migrations()


async def run_async_migrations() -> None:
    async with app_engine.begin() as conn:
        await conn.run_sync(
            lambda sync_conn: context.configure(
                connection=sync_conn,
                target_metadata=target_metadata,
                compare_type=True,
            )
        )
        await conn.run_sync(lambda _: context.run_migrations())
    await app_engine.dispose()


def run_migrations_online() -> None:
    asyncio.run(run_async_migrations())


if context.is_offline_mode():
    run_migrations_offline()
else:
    if config.attributes.get("connection") is not None:
        context.configure(connection=config.attributes["connection"], target_metadata=target_metadata)
        context.run_migrations()
    else:
        run_migrations_online()
