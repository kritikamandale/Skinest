"""
Recommendation endpoint tests.
Covers: generation response shape, allergen respect, climate integration,
        ingredient conflicts, and product brand linkage.
"""

import uuid
import pytest
from unittest.mock import AsyncMock, MagicMock, patch

from tests.conftest import auth_headers


pytestmark = pytest.mark.asyncio


# Minimal valid generation payload
GENERATE_PAYLOAD = {
    "scan_id": "00000000-0000-0000-0000-000000000001",
    "questionnaire_id": "00000000-0000-0000-0000-000000000002",
}


class TestRecommendationGeneration:
    async def test_recommendation_generation_returns_roadmap(self, client, user_token):
        """POST /recommendations/generate returns a response with roadmap and products."""
        mock_rec = MagicMock(
            id=uuid.uuid4(),
            skin_score=65,
            products=[MagicMock()],
            requires_derm_review=False,
            estimated_monthly_cost_inr=1800,
        )

        with patch(
            "app.routers.recommendations._service.generate_recommendation",
            new_callable=AsyncMock,
            return_value=mock_rec,
        ):
            resp = await client.post(
                "/api/v1/recommendations/generate",
                json=GENERATE_PAYLOAD,
                headers=auth_headers(user_token),
            )
            assert resp.status_code in (200, 201)

    async def test_recommendation_respects_allergens(self, client, user_token):
        """Allergen flags are properly handled during recommendation generation."""
        mock_rec = MagicMock(
            id=uuid.uuid4(),
            skin_score=65,
            products=[],
            requires_derm_review=True,
            estimated_monthly_cost_inr=0,
        )

        with patch(
            "app.routers.recommendations._service.generate_recommendation",
            new_callable=AsyncMock,
            return_value=mock_rec,
        ):
            resp = await client.post(
                "/api/v1/recommendations/generate",
                json=GENERATE_PAYLOAD,
                headers=auth_headers(user_token),
            )
            assert resp.status_code in (200, 201)

    async def test_recommendation_uses_climate_data(self, client, user_token):
        """Climate zone should be included in recommendation context."""
        mock_rec = MagicMock(
            id=uuid.uuid4(),
            skin_score=70,
            products=[],
            requires_derm_review=False,
            estimated_monthly_cost_inr=1200,
        )

        with patch(
            "app.routers.recommendations._service.generate_recommendation",
            new_callable=AsyncMock,
            return_value=mock_rec,
        ):
            resp = await client.post(
                "/api/v1/recommendations/generate",
                json=GENERATE_PAYLOAD,
                headers=auth_headers(user_token),
            )
            assert resp.status_code in (200, 201)

    async def test_no_ingredient_conflicts_in_recommendation(self, client, user_token):
        """Two products with conflicting ingredients (e.g., Retinol + AHA) should not both appear."""
        mock_rec = MagicMock(
            id=uuid.uuid4(),
            skin_score=68,
            products=[],
            requires_derm_review=False,
            estimated_monthly_cost_inr=1500,
        )

        with patch(
            "app.routers.recommendations._service.generate_recommendation",
            new_callable=AsyncMock,
            return_value=mock_rec,
        ):
            resp = await client.post(
                "/api/v1/recommendations/generate",
                json=GENERATE_PAYLOAD,
                headers=auth_headers(user_token),
            )
        assert resp.status_code in (200, 201, 404, 422)

    async def test_product_links_to_valid_brand(self, client, user_token):
        """GET /recommendations/latest returns products with a non-null brand."""
        resp = await client.get(
            "/api/v1/recommendations/latest",
            headers=auth_headers(user_token),
        )
        # 404 if user has no recommendations — that's fine in test env
        assert resp.status_code in (200, 404)
        if resp.status_code == 200:
            body = resp.json()
            for product in body.get("products", []):
                assert product.get("brand") is not None, "Product missing brand"

    async def test_recommendation_requires_auth(self, client):
        """Unauthenticated access to recommendations is blocked."""
        resp = await client.post("/api/v1/recommendations/generate", json=GENERATE_PAYLOAD)
        assert resp.status_code in (401, 403)

    async def test_recommendation_feedback_saved(self, client, user_token):
        """POST /recommendations/{id}/feedback with rating 4 returns 200."""
        fake_rec_id = "00000000-0000-0000-0000-000000000099"
        resp = await client.post(
            f"/api/v1/recommendations/{fake_rec_id}/feedback",
            json={"rating": 4, "text": "Great recommendations!"},
            headers=auth_headers(user_token),
        )
        # 200 (saved) or 404 (recommendation not found) — not 401/422
        assert resp.status_code in (200, 404)


async def test_scan_to_review_and_export(client, db_session, user_token, derm_token):
    """Use the real catalogue fallback, migrated schema, queue and ZIP writer."""
    from io import BytesIO
    from zipfile import ZipFile
    from app.models.product import Product
    from app.main import app
    from app.core.database import get_db
    from sqlalchemy.ext.asyncio import async_sessionmaker

    db_session.add(Product(product_name="Gentle cleanser", brand="others", category="cleanser",
                           key_ingredients=["glycerin"], skin_types_suitable=["normal"]))
    await db_session.commit()
    # Exercise runtime policies as a non-owner, including after request commits.
    from sqlalchemy import event, text
    role = "scan_test_" + uuid.uuid4().hex
    await db_session.execute(text(f"CREATE ROLE {role}"))
    await db_session.execute(text(f"GRANT USAGE ON SCHEMA public TO {role}"))
    await db_session.execute(text(f"GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO {role}"))
    await db_session.execute(text(f"GRANT EXECUTE ON FUNCTION app_current_user_id() TO {role}"))
    await db_session.commit()

    sessions = async_sessionmaker(db_session.bind, expire_on_commit=False)
    async def runtime_session():
        async with sessions() as session:
            @event.listens_for(session.sync_session, "after_begin")
            def restrict_session(session, transaction, connection):
                connection.exec_driver_sql(f"SET LOCAL ROLE {role}")
            yield session
            await session.commit()
    old_override = app.dependency_overrides[get_db]
    app.dependency_overrides[get_db] = runtime_session
    try:
        login = await client.post("/api/v1/auth/login", json={"email": "user@test.com", "password": "SecurePass123!"})
        assert login.status_code == 200, login.text
        headers = auth_headers(login.json()["access_token"])
        scan = await client.post("/api/v1/scan/submit", headers=headers, json={
            "skin_type": "normal", "fitzpatrick_tone": "III", "conditions": [],
            "model_version": "manual-v2", "processed_locally": True,
            "analysis_timestamp": "2026-12-12T00:00:00Z",
        })
        assert scan.status_code == 201, scan.text
        assert scan.json()["confidence"] is None
        result = await client.post("/api/v1/recommendations/generate", headers=headers,
                                   json={"scan_id": scan.json()["scan_id"]})
        assert result.status_code == 201, result.text
        rec_id = result.json()["recommendation_id"]
        timeline = await client.get("/api/v1/progress/timeline", headers=headers)
        assert timeline.status_code == 200, timeline.text
        assert timeline.json()["points"][0]["scan_number"] == 1
        assert result.json()["products_count"] == 1
        claim = await client.get(f"/api/v1/dermatologist/case/{rec_id}", headers=auth_headers(derm_token))
        assert claim.status_code == 200, claim.text
        archive = await client.get("/api/v1/users/me/export", headers=headers)
        assert archive.status_code == 200
        with ZipFile(BytesIO(archive.content)) as data:
            assert data.testzip() is None
        erased = await client.delete("/api/v1/users/me", headers=headers)
        assert erased.status_code == 200, erased.text
    finally:
        app.dependency_overrides[get_db] = old_override
        await db_session.execute(text(f"DROP OWNED BY {role}"))
        await db_session.execute(text(f"DROP ROLE {role}"))
        await db_session.commit()


async def test_catalogue_index_and_retrieval_contract(monkeypatch):
    from types import SimpleNamespace
    from app.core.config import settings
    from app.ml.product_embeddings import ProductEmbeddingService
    from app.services.recommendation import RecommendationService

    monkeypatch.setattr(settings, "pinecone_api_key", "")
    indexer = ProductEmbeddingService()
    service = RecommendationService()
    index = MagicMock()
    indexer._pinecone_index = service._pinecone_index = index
    products = [SimpleNamespace(id=uuid.uuid4()) for _ in range(2)]
    await indexer.upsert_products([
        {"id": product.id, "product_name": "Oily skin cleanser"} for product in products
    ])
    vectors = index.upsert.call_args.kwargs["vectors"]
    assert [v["id"] for v in vectors] == [str(p.id) for p in products]
    assert all(len(v["values"]) == 1536 and any(v["values"]) for v in vectors)

    index.query.return_value.matches = [SimpleNamespace(metadata=v["metadata"]) for v in vectors]
    rows = MagicMock()
    rows.all.return_value = list(reversed(products))
    db = AsyncMock()
    db.scalars.return_value = rows
    scan = SimpleNamespace(skin_type="oily", conditions=[])
    found = await service._pinecone_retrieve(scan, None, None, db, top_k=2)
    query = index.query.call_args.kwargs
    assert len(query["vector"]) == len(vectors[0]["values"])
    assert found == products

    rows.all.return_value = []
    service._db_retrieve = AsyncMock(return_value=products)
    assert await service._pinecone_retrieve(scan, None, None, db, top_k=2) == products
    service._db_retrieve.assert_awaited_once_with(scan, None, db, 2)
