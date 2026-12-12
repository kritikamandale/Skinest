"""
Product embedding generator — encodes product text into vectors for similarity search.
Set PINECONE_API_KEY to index catalogue products. When indexing is disabled,
the recommendation service retrieves products directly from PostgreSQL.
"""

import asyncio
import logging

from app.core.config import settings

logger = logging.getLogger(__name__)


class ProductEmbeddingService:
    def __init__(self) -> None:
        self._pinecone_index = None
        if settings.pinecone_api_key:
            self._try_init_pinecone()

    def _try_init_pinecone(self) -> None:
        try:
            from pinecone import Pinecone, ServerlessSpec  # type: ignore[import]
            pc = Pinecone(api_key=settings.pinecone_api_key)
            existing = [i.name for i in pc.list_indexes()]
            if settings.pinecone_index_name not in existing:
                pc.create_index(
                    name=settings.pinecone_index_name,
                    dimension=1536,
                    metric="cosine",
                    spec=ServerlessSpec(cloud="aws", region="us-east-1"),
                )
            self._pinecone_index = pc.Index(settings.pinecone_index_name)
            logger.info("Pinecone index '%s' connected.", settings.pinecone_index_name)
        except Exception as exc:
            logger.warning("Pinecone unavailable — vector search disabled. %s", exc)

    async def embed_product(self, product: dict) -> list[float]:
        fields = [str(product.get(key) or "") for key in ("product_name", "name", "brand", "category")]
        for key in ("targets_conditions", "skin_types_suitable", "key_ingredients", "climate_zones_suitable"):
            fields.extend(product.get(key) or [])
        return text_to_hashing_vector(" ".join(fields))

    async def upsert_products(self, products: list[dict]) -> None:
        if self._pinecone_index is None:
            raise RuntimeError("Configure a 1536-dimensional Pinecone index before indexing products")
        for start in range(0, len(products), 100):
            vectors = []
            for product in products[start:start + 100]:
                product_id = str(product["id"])
                vectors.append({"id": product_id, "values": await self.embed_product(product),
                                "metadata": {"product_id": product_id}})
            await asyncio.to_thread(self._pinecone_index.upsert, vectors=vectors)

    async def search_similar(self, query_vector: list[float], top_k: int = 10) -> list[dict]:
        if self._pinecone_index is None:
            return []
        result = await asyncio.to_thread(
            self._pinecone_index.query, vector=query_vector, top_k=top_k, include_metadata=True
        )
        return [m.metadata for m in result.matches]


def text_to_hashing_vector(text: str, dims: int = 1536) -> list[float]:
    """
    Deterministic text → float vector via feature hashing.
    Consistent across calls with same text — suitable for Pinecone queries
    when product embeddings were generated with the same method.
    """
    from sklearn.feature_extraction.text import HashingVectorizer  # lazy import

    vectorizer = HashingVectorizer(n_features=dims, alternate_sign=False, norm="l2")
    sparse = vectorizer.transform([text])
    arr = sparse.toarray()[0].astype("float32")
    return arr.tolist()
