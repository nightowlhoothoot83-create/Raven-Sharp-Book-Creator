"""Raven Sharp Book Creator v2 extensions.

Adds the missing generic-brand workflow without rewriting the stable legacy API:
- upload a PDF/DOCX/TXT/MD/JSON brand bible or blueprint
- persist the extracted guidance into the existing brand profile
- create a short-lived, one-time handoff package for Raven Sharp Video Creator
"""
from __future__ import annotations

import asyncio
import base64
import io
import json
import os
import re
import secrets
from datetime import datetime, timedelta, timezone
from typing import Optional
from urllib.parse import quote, urlsplit

import httpx

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

import server as legacy

app = legacy.app
v2 = APIRouter(prefix="/api/v2", tags=["v2"])

MAX_DOCUMENT_BYTES = 10 * 1024 * 1024
MAX_BIBLE_CHARS = 60_000
VIDEO_CREATOR_URL = os.environ.get("VIDEO_CREATOR_URL", "https://content.raven-sharp.com")
ALLOWED_DOCUMENT_MIMES = {
    "application/pdf",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/json",
    "text/plain",
    "text/markdown",
    "application/octet-stream",
    "",
}


class BrandDocumentUploadIn(BaseModel):
    filename: str
    mime: str = "application/octet-stream"
    content_base64: str
    append: bool = True


def _safe_key_name(filename: str) -> str:
    base = os.path.basename(filename or "").strip() or "document"
    safe = re.sub(r"[^A-Za-z0-9._-]", "_", base)
    return safe[:120] or "document"


def _validated_document_mime(mime: str) -> str:
    value = (mime or "").lower().strip()
    if value not in ALLOWED_DOCUMENT_MIMES:
        raise HTTPException(400, "Unsupported document MIME type")
    return value or "application/octet-stream"


def _extract_document_text(data: bytes, filename: str, mime: str) -> str:
    name = (filename or "").lower()
    mime = (mime or "").lower()
    try:
        if name.endswith(".pdf") or mime == "application/pdf":
            from pypdf import PdfReader
            reader = PdfReader(io.BytesIO(data))
            return "\n\n".join((page.extract_text() or "").strip() for page in reader.pages).strip()
        if name.endswith(".docx") or "wordprocessingml" in mime:
            from docx import Document
            doc = Document(io.BytesIO(data))
            return "\n".join(p.text.strip() for p in doc.paragraphs if p.text.strip()).strip()
        if name.endswith(".json") or mime == "application/json":
            obj = json.loads(data.decode("utf-8", errors="replace"))
            return json.dumps(obj, ensure_ascii=False, indent=2)
        if name.endswith((".txt", ".md", ".markdown")) or mime in {"text/plain", "text/markdown", "application/octet-stream", ""}:
            return data.decode("utf-8", errors="replace").strip()
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(400, "Could not read brand document") from exc
    raise HTTPException(400, "Unsupported brand document. Use PDF, DOCX, TXT, MD or JSON.")


@v2.post("/brand-profiles/{profile_id}/upload-document")
async def upload_brand_document(
    profile_id: str,
    payload: BrandDocumentUploadIn,
    user: dict = Depends(legacy.get_user),
):
    profile = await legacy.db.brand_profiles.find_one(
        {"id": profile_id, "user_id": user["id"]}, {"_id": 0}
    )
    if not profile:
        raise HTTPException(404, "Brand profile not found")

    validated_mime = _validated_document_mime(payload.mime)
    safe_filename = _safe_key_name(payload.filename)
    try:
        raw = base64.b64decode(payload.content_base64, validate=True)
    except Exception as exc:
        raise HTTPException(400, "Invalid base64 document data") from exc
    if not raw:
        raise HTTPException(400, "Brand document is empty")
    if len(raw) > MAX_DOCUMENT_BYTES:
        raise HTTPException(413, "Brand document is too large (10 MB maximum)")

    extracted = await asyncio.to_thread(
        _extract_document_text, raw, safe_filename, validated_mime
    )
    if not extracted:
        raise HTTPException(422, "No readable text was found in the brand document")

    existing = (profile.get("brand_bible") or "").strip()
    header = f"SOURCE DOCUMENT: {safe_filename}\n"
    if payload.append and existing:
        available = MAX_BIBLE_CHARS - len(existing) - 2 - len(header)
        if available > 0:
            section_text = extracted[:available]
            brand_bible = f"{existing}\n\n{header}{section_text}"
        else:
            section_text = ""
            brand_bible = existing
    else:
        available = max(0, MAX_BIBLE_CHARS - len(header))
        section_text = extracted[:available]
        brand_bible = f"{header}{section_text}"[:MAX_BIBLE_CHARS]
    document_truncated = len(section_text) < len(extracted)

    url = ""
    try:
        object_name = f"{secrets.token_hex(8)}-{safe_filename}"
        url = await legacy.upload_to_r2(
            raw,
            f"book-creator-brand-documents/{user['id']}/{profile_id}",
            object_name,
            validated_mime,
        )
    except Exception:
        legacy.log.exception("Brand document R2 upload failed; extracted text will still be saved")

    document_record = {
        "filename": safe_filename,
        "mime": validated_mime,
        "url": url,
        "bytes": len(raw),
        "extracted_chars": len(extracted),
        "prompt_chars_added": len(section_text),
        "prompt_truncated": document_truncated,
        "uploaded_at": datetime.now(timezone.utc).isoformat(),
    }
    await legacy.db.brand_profiles.update_one(
        {"id": profile_id, "user_id": user["id"]},
        {
            "$set": {"brand_bible": brand_bible, "updated_at": datetime.now(timezone.utc).isoformat()},
            "$push": {"source_documents": document_record},
        },
    )
    return {
        "ok": True,
        "profile_id": profile_id,
        "document": document_record,
        "brand_bible_chars": len(brand_bible),
        "truncated": document_truncated,
    }


async def _ensure_handoff_indexes():
    await legacy.db.video_handoffs.create_index("token", unique=True)
    await legacy.db.video_handoffs.create_index("expires_at", expireAfterSeconds=0)


@v2.post("/books/{book_id}/video-handoff")
async def create_video_handoff(book_id: str, user: dict = Depends(legacy.get_user)):
    book = await legacy.db.books.find_one(
        {"id": book_id, "user_id": user["id"]}, {"_id": 0}
    )
    if not book:
        raise HTTPException(404, "Book not found")

    profile = None
    if book.get("brand_profile_id"):
        profile = await legacy.db.brand_profiles.find_one(
            {"id": book["brand_profile_id"], "user_id": user["id"]}, {"_id": 0}
        )

    pages = book.get("pages") or []
    bundle = {
        "source": "raven_sharp_book_creator",
        "book_id": book["id"],
        "title": book.get("title") or "Untitled Book",
        "suggested_project_title": f"{book.get('title') or 'Untitled Book'} — Video",
        "pages": [
            {
                "page": i + 1,
                "text": p.get("text", ""),
                "image_url": p.get("image_url"),
                "image_prompt": p.get("image_prompt"),
            }
            for i, p in enumerate(pages)
        ],
        "reference_images": [p.get("image_url") for p in pages if p.get("image_url")],
        "brand": {
            "name": (profile or {}).get("name", ""),
            "brand_bible": (profile or {}).get("brand_bible", ""),
            "primary_color": (profile or {}).get("primary_color"),
            "secondary_color": (profile or {}).get("secondary_color"),
            "logo_url": (profile or {}).get("logo_url"),
            "characters": (profile or {}).get("characters", []),
        } if profile else None,
        "created_at": datetime.now(timezone.utc).isoformat(),
    }

    await _ensure_handoff_indexes()
    token = secrets.token_urlsafe(32)
    expires_at = datetime.now(timezone.utc) + timedelta(minutes=30)
    await legacy.db.video_handoffs.insert_one({
        "token": token,
        "user_id": user["id"],
        "bundle": bundle,
        "created_at": datetime.now(timezone.utc),
        "expires_at": expires_at,
        "redeemed_at": None,
    })
    target = f"{VIDEO_CREATOR_URL.rstrip('/')}?book_handoff={quote(token)}"
    return {"ok": True, "token": token, "expires_at": expires_at.isoformat(), "target_url": target}


@v2.get("/handoffs/{token}")
async def redeem_video_handoff(token: str):
    now = datetime.now(timezone.utc)
    handoff = await legacy.db.video_handoffs.find_one_and_update(
        {"token": token, "redeemed_at": None, "expires_at": {"$gt": now}},
        {"$set": {"redeemed_at": now}},
    )
    if not handoff:
        raise HTTPException(410, "Handoff is invalid, expired, or already used")
    return handoff["bundle"]


class IllustratePageIn(BaseModel):
    expected_updated_at: str


@v2.post("/books/{book_id}/pages/{page_number}/illustrate")
async def illustrate_book_page(book_id: str, page_number: int, payload: IllustratePageIn, user: dict = Depends(legacy.get_user)):
    """Generate only one missing page and checkpoint it before returning."""
    owner = {"id": book_id, "user_id": user["id"]}
    book = await legacy.db.books.find_one(owner, {"_id": 0})
    pages = (book or {}).get("pages") or []
    if not book or not 1 <= page_number <= len(pages):
        raise HTTPException(404, "Book or page not found")
    index = page_number - 1
    page = pages[index]
    if book.get("updated_at") != payload.expected_updated_at:
        raise HTTPException(409, "This book changed. Reopen it before continuing.")
    if page.get("image_url"):
        return {"page": page_number, "image_url": page["image_url"], "updated_at": book["updated_at"], "already_done": True}
    prompt = (page.get("image_prompt") or "").strip()
    if not prompt:
        raise HTTPException(400, "This page needs an illustration prompt.")
    profile_id = book.get("brand_profile_id")
    if not profile_id:
        raise HTTPException(400, "This book has no saved brand profile.")
    profile = await legacy.db.brand_profiles.find_one({"id": profile_id, "user_id": user["id"]}, {"_id": 0})
    if not profile:
        raise HTTPException(400, "This book’s saved brand profile is unavailable.")
    # This saved book has already used a book slot. The monthly book limit
    # must not prevent an owner from finishing its allowed pages.
    limits = legacy.TIERS.get(user.get("tier", "free"), legacy.TIERS["free"])
    if len(pages) > limits["pages_per_book"]:
        raise HTTPException(403, "This book has more pages than your current plan allows.")
    token = secrets.token_urlsafe(24)
    now = datetime.now(timezone.utc)
    query = {**owner, "updated_at": book["updated_at"], f"pages.{index}.image_url": {"$in": [None, ""]}, "$or": [
        {"illustration_lock": {"$exists": False}},
        {"illustration_lock.expires_at": {"$lte": now}},
    ]}
    claim = await legacy.db.books.update_one(query, {"$set": {"illustration_lock": {"token": token, "expires_at": now + timedelta(minutes=10)}}})
    if not claim.modified_count:
        raise HTTPException(409, "An illustration is already in progress, or the book changed. Reopen it before continuing.")
    claim_owner = {**owner, "illustration_lock.token": token}
    needs_unlock = True
    try:
        context = await legacy._resolve_brand_context(profile_id, user["id"])
        full_prompt = f"{context}\n\n{prompt}" if context else prompt
        ref = next((c.get("image_url") for c in (profile.get("characters") or []) if c.get("image_url")), None)
        ref_b64, ref_mime = None, "image/png"
        if ref:
            public_url = os.environ.get("R2_PUBLIC_URL") or f"{legacy.R2_ENDPOINT}/{legacy.R2_BUCKET}"
            base, source = urlsplit(public_url), urlsplit(ref)
            if not base.hostname or source.scheme != "https" or source.netloc != base.netloc or not source.path.startswith(base.path.rstrip("/") + "/"):
                raise HTTPException(400, "Re-upload the saved character reference through the Book Creator before illustrating.")
            async with httpx.AsyncClient(timeout=20, follow_redirects=False) as client:
                response = await client.get(ref)
            if not response.is_success or not response.content:
                raise HTTPException(502, "Could not load the saved character reference. Artwork was not generated.")
            ref_mime = response.headers.get("content-type", "image/png").split(";")[0]
            if ref_mime not in {"image/png", "image/jpeg", "image/webp"}:
                raise HTTPException(400, "The saved character reference must be a PNG, JPEG or WebP.")
            ref_b64 = base64.b64encode(response.content).decode()
        image_b64 = await legacy.gemini_image(full_prompt, ref_b64, ref_mime, single_attempt=True)
        if not image_b64:
            raise HTTPException(502, "The illustration provider returned no artwork for this page.")
        image = base64.b64decode(image_b64, validate=True)
        if image.startswith(b"\x89PNG\r\n\x1a\n"):
            mime, extension = "image/png", "png"
        elif image.startswith(b"\xff\xd8"):
            mime, extension = "image/jpeg", "jpg"
        elif image.startswith(b"RIFF") and image[8:12] == b"WEBP":
            mime, extension = "image/webp", "webp"
        else:
            raise HTTPException(502, "The illustration provider returned an unsupported image format.")
        image_url = await legacy.upload_to_r2(image, f"book-creator-assets/{user['id']}", f"{book_id}-page-{page_number}.{extension}", mime)
        if not image_url:
            raise HTTPException(502, "Could not store this page’s artwork. No later pages were attempted.")
        updated_at = datetime.now(timezone.utc).isoformat()
        completed = await legacy.db.books.update_one(claim_owner, {
            "$set": {f"pages.{index}.image_url": image_url, "updated_at": updated_at},
            "$unset": {"illustration_lock": ""},
        })
        if not completed.modified_count:
            raise HTTPException(409, "This page could not be checkpointed. Reopen the book before continuing.")
        needs_unlock = False
        return {"page": page_number, "image_url": image_url, "updated_at": updated_at, "already_done": False}
    finally:
        if needs_unlock:
            await legacy.db.books.update_one(claim_owner, {"$unset": {"illustration_lock": ""}})


@v2.get("/capabilities")
async def v2_capabilities():
    return {
        "generic_brand_profiles": True,
        "brand_document_upload": ["pdf", "docx", "txt", "md", "json"],
        "reference_image_upload": True,
        "book_to_video_handoff": True,
    }


app.include_router(v2)
