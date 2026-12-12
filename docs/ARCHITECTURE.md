# System Architecture & Data Flow

## Overview

The Next.js 15 frontend runs four TensorFlow.js classifiers in the browser. FastAPI validates submitted predictions, stores scan records and generates recommendations with the catalogue and optional Groq service.

---

## High-Level Component Diagram

```
┌─────────────────────────────────────────────────────────────────┐
│                        CLIENT BROWSER                           │
│                                                                 │
│  ┌──────────────┐   ┌──────────────────┐   ┌────────────────┐  │
│  │  Camera API  │──▶│  TF.js Skin      │──▶│  React UI      │  │
│  │  (WebRTC)    │   │  Classifier      │   │  (Next.js 15)  │  │
│  └──────────────┘   └──────────────────┘   └───────┬────────┘  │
│                                                     │           │
└─────────────────────────────────────────────────────┼───────────┘
                                                      │ HTTPS
                          ┌───────────────────────────▼───────────┐
                          │            NGINX (Reverse Proxy)       │
                          └──────────┬──────────────────┬──────────┘
                                     │                  │
                    ┌────────────────▼──┐    ┌──────────▼──────────┐
                    │  Next.js Server   │    │    FastAPI (Python)  │
                    │  - NextAuth.js    │    │    - /api/v1/*       │
                    │  - API Proxy      │    │    - Pydantic v2     │
                    │  - SSR/RSC        │    │    - SQLAlchemy 2.0  │
                    └────────────────┬──┘    └──────────┬──────────┘
                                     │                  │
                          ┌──────────┘                  │
                          │          ┌──────────────────┼─────────────────┐
                          │          │                  │                 │
                    ┌─────▼──┐  ┌────▼────┐  ┌─────────▼────┐  ┌────────▼──────┐
                    │  JWT   │  │PostgreSQL│  │    Redis 7   │  │   Pinecone    │
                    │Session │  │    15    │  │  (sessions + │  │ (product vec- │
                    │(Redis) │  │(primary) │  │   cache)     │  │  tor store)   │
                    └────────┘  └─────────┘  └──────────────┘  └───────────────┘
                                                                        │
                                                              ┌─────────▼──────────┐
                                                              ┌─────────────────────┐
                                                              │   Groq AI Engine    │
                                                              │ Recommendation Eng. │
                                                              └─────────────────────┘
```

---

## Request Data Flow — Full Scan Cycle

```
1. The user enables the camera and captures a frame with a detected face.
2. The browser crops the face and runs the skin type, tone, condition and acne severity models.
3. The client posts labels, available scores and model metadata to /api/v1/scan/submit.
   Users can also submit self-reported labels through the manual entry flow.
4. FastAPI validates and saves the scan and its conditions in PostgreSQL.

5. QUESTIONNAIRE
   └─▶ User answers 12 questions: sleep quality, diet, stress, water intake,
       UV exposure, pollution level, exercise, current products
   └─▶ POST /api/v1/questionnaire → stored in PostgreSQL
   └─▶ Climate data fetched from OpenWeatherMap by user's city (cached Redis)

6. RECOMMENDATION ENGINE
   Retrieve active catalogue products from PostgreSQL or optional Pinecone.
   Filter declared allergens against available ingredient data.
   Generate a routine with Groq or the local fallback and save the matched products.

7. DERMATOLOGIST REVIEW (async)
   └─▶ Case added to review queue in PostgreSQL
   └─▶ Dermatologist dashboard polls queue
   └─▶ Approve / modify / reject recommendation
   └─▶ User notified via email

8. RESULTS DELIVERED
   └─▶ Frontend polls GET /api/v1/results/{scan_id}
   └─▶ Framer Motion animated results page
   └─▶ Product cards with Nykaa/Minimalist/Dermaco deep links
   └─▶ 8-week skincare roadmap generated
```

---

## Database Schema (Logical)

```
users
  id, email, password_hash, role, name, age, gender, skin_tone,
  city, created_at, last_login

skin_scans
  id, user_id, skin_type, analysis_confidence_score, lighting_quality_score,
  raw_analysis_json, scan_timestamp, created_at

skin_conditions
  id, scan_id, condition_name, severity, affected_zone, confidence_score

questionnaire_responses
  id, user_id, scan_id, sleep_quality, diet_score, stress_level,
  water_intake_liters, uv_exposure_hours, pollution_city, exercise_days,
  current_products[], submitted_at

recommendations
  id, scan_id, user_id, ai_response{}, products[], routine{},
  lifestyle_changes[], dermatologist_approved, approved_by, created_at

products
  id, brand (nykaa|minimalist|dermaco), name, slug, category,
  ingredients[], price_inr, image_url, affiliate_url, embedding_id,
  active

progress_scans
  id, user_id, scan_id, recommendation_id, scan_number, overall_skin_score, scanned_at

dermatologist_reviews
  id, scan_id, dermatologist_id, status, notes, modified_recommendations{},
  reviewed_at
```

---

## Authentication Flow

```
Login ──▶ POST /api/auth (NextAuth)
          └─▶ Credentials verified against PostgreSQL
          └─▶ JWT access token (15 min) + refresh token (7 days)
          └─▶ Refresh token stored in Redis (revocable)
          └─▶ HttpOnly cookie set

Protected route ──▶ middleware.ts checks session
                    └─▶ Role extracted from JWT
                    └─▶ Route matrix enforced (USER / DERM / ADMIN)
```

---

## AI Model Architecture

### In-Browser (TF.js)
- **Model**: MobileNetV2 fine-tuned on skin dataset
- **Input**: 224×224 RGB face crop
- **Output**: 5-class skin type + 8 condition probabilities
- **Latency**: < 200ms on mobile (WebGL backend)
- **Files**: `/public/models/skin_model/model.json` + shards

### Server-Side Validation (scikit-learn)
- **Features**: Color histogram, texture (LBP), HOG descriptors from OpenCV
- **Model**: Gradient Boosting Classifier
- **Purpose**: Cross-validate TF.js result; catch adversarial/poor lighting inputs

### Recommendation Engine (Groq AI Engine)
- **Model**: Llama-3.3-70b / DeepSeek-r1
- **Prompt strategy**: Structured JSON context + chain-of-thought reasoning
- **Output schema**: Validated with Pydantic before storage
- **Fallback**: Pre-computed rule-based recommendations if AI Engine is unavailable

---

## Deployment Topology

```
Production:

  Vercel (Next.js)  ◄──HTTPS──►  Railway/Render (FastAPI)
         │                                │
         │                         ┌──────┴──────┐
         │                         │  Neon/RDS   │  PostgreSQL
         │                         │  Upstash    │  Redis
         │                         │  Pinecone   │  Vectors
         │                         │  AWS S3     │  Optional storage
         │                         └─────────────┘
         │
   Sentry + PostHog (observability)
```

---

## Security Measures

| Layer | Control |
|-------|---------|
| Auth | JWT HS256, refresh token rotation, HttpOnly cookies |
| Transport | TLS 1.3 (HTTPS everywhere) |
| Camera frames | Processed locally in the browser |
| API | Rate limiting (Redis sliding window), input validation (Pydantic) |
| Database | Parameterized queries (SQLAlchemy ORM), no raw SQL |
| Secrets | Environment variables only — never in code |
| CORS | Allowlist via `ALLOWED_ORIGINS` env var |
