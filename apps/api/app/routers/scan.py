"""
Scan router — feature vector submission, history, result retrieval.

Privacy contract: the raw facial image NEVER reaches this server.
The current client sends labels and available model scores.
Every scan record is stored with image_permanently_deleted = TRUE.
"""

import uuid
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.core.config import settings
from app.core.database import get_db
from app.core.dependencies import require_user
from app.models.user import User
from app.models.scan import SkinCondition, SkinScan
from app.schemas.scan import (
    PaginatedScans,
    ScanListResponse,
    ScanResponse,
    ScanSubmitRequest,
    ScanSubmitResponse,
)
from app.services import onboarding_service
from app.services.skin_analysis import SkinAnalysisService

router = APIRouter()
_analysis_svc = SkinAnalysisService()


@router.post("/submit", response_model=ScanSubmitResponse, status_code=status.HTTP_201_CREATED)
async def submit_scan(
    payload: ScanSubmitRequest,
    db: AsyncSession = Depends(get_db),
    current_user=Depends(require_user),
):
    """
    Save structured predictions or an explicitly self-reported skin profile.
    Legacy clients may include a vector for range and variance checks.
    """
    # Serialize quota checks with the scan insert for this user.
    await db.execute(select(User.id).where(User.id == current_user.id).with_for_update())
    day_ago = datetime.now(timezone.utc) - timedelta(days=1)
    scans_today_q = await db.execute(
        select(func.count(SkinScan.id)).where(
            SkinScan.user_id == current_user.id,
            SkinScan.scan_timestamp >= day_ago,
        )
    )
    if scans_today_q.scalar_one() >= settings.max_scans_per_user_per_day:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=(
                f"Daily scan limit reached "
                f"({settings.max_scans_per_user_per_day} per 24 hours). "
                "Please try again later."
            ),
        )

    vector_stats = {}
    warnings = []
    bias_flag = False
    if payload.feature_vector is not None:
        validation = _analysis_svc.validate_feature_vector(
            payload.feature_vector, payload.skin_type, payload.skin_type_confidence, payload.fitzpatrick_tone
        )
        if not validation.is_valid:
            raise HTTPException(status_code=422, detail={"message": "Feature vector validation failed", "warnings": validation.warnings})
        vector_stats, warnings, bias_flag = validation.vector_stats, validation.warnings, validation.bias_flag
    elif payload.model_version == "skin-multimodel-v2":
        if payload.skin_type_confidence < 0.4:
            raise HTTPException(status_code=422, detail="Skin type uncertain. Retake the scan or use manual input.")
        if payload.tone_confidence < 0.7:
            bias_flag = True
            warnings.append("The photo-based tone estimate is uncertain. Check your tone before using these results.")

    scan = SkinScan(
        user_id=current_user.id,
        scan_timestamp=datetime.now(timezone.utc),
        skin_type=payload.skin_type,
        analysis_confidence_score=payload.skin_type_confidence,
        lighting_quality_score=payload.lighting_quality_score,
        image_permanently_deleted=True,
        image_was_processed_locally=True,
        image_deleted_at=datetime.now(timezone.utc),
        raw_analysis_json={
            "fitzpatrick_tone": payload.fitzpatrick_tone,
            "model_version": payload.model_version,
            "analysis_timestamp": payload.analysis_timestamp,
            "vector_stats": vector_stats,
            "tone_confidence": payload.tone_confidence,
            "warnings": warnings,
            "bias_flag": bias_flag,
        },
    )
    db.add(scan)
    await db.flush()  # populate scan.id before inserting conditions

    for cond in payload.conditions:
        db.add(SkinCondition(
            scan_id=scan.id,
            condition_name=cond.name,
            severity=cond.severity,
            affected_zone=cond.zone,
            confidence_score=cond.confidence,
        ))

    # Step 2 of onboarding complete — advance the gate (advance-only, USER role only).
    onboarding_service.advance_onboarding(current_user, "scan_done")

    await db.commit()

    bias_message = warnings[0] if bias_flag and warnings else None

    return ScanSubmitResponse(
        scan_id=scan.id,
        skin_type=payload.skin_type,
        fitzpatrick_tone=payload.fitzpatrick_tone,
        confidence=payload.skin_type_confidence,
        conditions_detected=len(payload.conditions),
        bias_flag=bias_flag,
        bias_message=bias_message,
    )


@router.get("/history", response_model=PaginatedScans)
async def scan_history(
    page: int = Query(default=1, ge=1),
    per_page: int = Query(default=10, ge=1, le=50),
    db: AsyncSession = Depends(get_db),
    current_user=Depends(require_user),
):
    """Return paginated scan history for the authenticated user, newest first."""
    offset = (page - 1) * per_page

    total_q = await db.execute(
        select(func.count(SkinScan.id)).where(SkinScan.user_id == current_user.id)
    )
    total = total_q.scalar_one()

    scans_q = await db.execute(
        select(SkinScan)
        .where(SkinScan.user_id == current_user.id)
        .order_by(SkinScan.scan_timestamp.desc())
        .offset(offset)
        .limit(per_page)
    )
    scans = scans_q.scalars().all()

    return PaginatedScans(
        items=[ScanListResponse.model_validate(s) for s in scans],
        total=total,
        page=page,
        per_page=per_page,
        has_more=(offset + per_page) < total,
    )


@router.get("/{scan_id}", response_model=ScanResponse)
async def get_scan(
    scan_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
    current_user=Depends(require_user),
):
    """
    Return a single scan with its conditions.
    Users can only access their own scans.
    fitzpatrick_tone is injected from the raw_analysis_json JSONB column.
    """
    result = await db.execute(
        select(SkinScan)
        .options(selectinload(SkinScan.conditions))
        .where(SkinScan.id == scan_id, SkinScan.user_id == current_user.id)
    )
    scan = result.scalar_one_or_none()

    if scan is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Scan not found")

    response = ScanResponse.model_validate(scan)

    # fitzpatrick_tone lives in JSONB until a dedicated column is added in a future migration
    if scan.raw_analysis_json:
        response.fitzpatrick_tone = scan.raw_analysis_json.get("fitzpatrick_tone")

    return response
