"""Offline tests for durable page checkpoints and single-attempt provider routing."""
import asyncio
import ast
import base64
import copy
import os
import secrets
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Optional
from urllib.parse import urlsplit


def source(path, func):
    raw = Path(path).read_text() if not os.getenv("BOOK_TEST_" + func) else os.environ["BOOK_TEST_" + func]
    module = ast.parse(raw, filename=path)
    node = next(n for n in module.body if isinstance(n, ast.AsyncFunctionDef) and n.name == func)
    node.decorator_list = []
    return compile(ast.Module(body=[node], type_ignores=[]), path, "exec")


class HTTPException(Exception):
    def __init__(self, status_code, detail):
        self.status_code, self.detail = status_code, detail


def value_at(record, key):
    value = record
    for part in key.split("."):
        if value is None:
            break
        value = value[int(part)] if isinstance(value, list) else value.get(part)
    return value


def matches(doc, query):
    for k, v in query.items():
        if k == "$or":
            if not any(matches(doc, branch) for branch in v):
                return False
            continue
        actual = value_at(doc, k)
        if not isinstance(v, dict):
            if actual != v:
                return False
        elif "$in" in v and actual not in v["$in"]:
            return False
        elif "$exists" in v and (actual is not None) != v["$exists"]:
            return False
        elif "$lte" in v and (actual is None or actual > v["$lte"]):
            return False
    return True


class Collection:
    def __init__(self, doc):
        self.doc = doc

    async def find_one(self, query, projection):
        return copy.deepcopy(self.doc) if matches(self.doc, query) else None

    async def update_one(self, query, changes):
        if not matches(self.doc, query):
            return SimpleNamespace(modified_count=0)
        for k, v in changes.get("$set", {}).items():
            path = k.split(".")
            if len(path) == 1:
                self.doc[k] = v
            else:
                self.doc["pages"][int(path[1])][path[2]] = v
        for k in changes.get("$unset", {}):
            self.doc.pop(k, None)
        return SimpleNamespace(modified_count=1)


class IllustrationTest(unittest.IsolatedAsyncioTestCase):
    async def test_checkpoints_owner_concurrency_and_resume(self):
        book = {"id":"book", "user_id":"owner", "brand_profile_id":"brand", "updated_at":"original",
                "pages":[{"text":"One","image_prompt":"draw kite"}, {"text":"Two","image_prompt":"draw cart"}]}
        books = Collection(book)
        brand = Collection({"id":"brand","user_id":"owner","characters":[]})
        charges, uploads = [], []
        started, allow_finish = asyncio.Event(), asyncio.Event()
        png = b"\x89PNG\r\n\x1a\nfixture"

        async def provider(prompt, ref, mime, single_attempt=False):
            self.assertTrue(single_attempt)
            charges.append(prompt)
            if 'kite' in prompt:
                started.set()
                await allow_finish.wait()
            if 'cart' in prompt and charges.count(prompt) == 1:
                raise HTTPException(429, 'retry later')
            return base64.b64encode(png).decode()

        async def upload(data, prefix, filename, mime):
            self.assertEqual(data,png)
            self.assertEqual(mime,"image/png")
            uploads.append(filename)
            return "https://assets.example/" + filename

        async def context(*args):
            return "Consistent characters"

        legacy = SimpleNamespace(db=SimpleNamespace(books=books, brand_profiles=brand),get_user=None,
            gemini_image=provider, upload_to_r2=upload, _resolve_brand_context=context,
            TIERS={"free":{"pages_per_book":10},"owner":{"pages_per_book":99}})
        ns = dict(globals(), legacy=legacy, Depends=lambda get_user:None, IllustratePageIn=SimpleNamespace)
        exec(source("backend/app_v2.py","illustrate_book_page"),ns)
        illustrate=ns["illustrate_book_page"]
        user={"id":"owner","tier":"owner"}
        payload=lambda:SimpleNamespace(expected_updated_at=book["updated_at"])
        with self.assertRaises(HTTPException) as other:
            await illustrate("book",1,payload(),{"id":"intruder"})
        self.assertEqual(other.exception.status_code,404)
        task=asyncio.create_task(illustrate("book",1,payload(),user))
        await started.wait()
        with self.assertRaises(HTTPException) as locked:
            await illustrate("book",1,payload(),user)
        self.assertEqual(locked.exception.status_code,409)
        allow_finish.set()
        first=await task
        self.assertEqual(book["pages"][0]["image_url"],first["image_url"])
        self.assertEqual(book["pages"][0]["text"],"One")
        self.assertTrue((await illustrate("book",1,payload(),user))["already_done"])
        with self.assertRaises(HTTPException) as rate:
            await illustrate("book",2,payload(),user)
        self.assertEqual(rate.exception.status_code,429)
        self.assertNotIn("illustration_lock",book)
        self.assertNotIn("image_url",book["pages"][1])
        second=await illustrate("book",2,payload(),user)
        self.assertEqual(book["pages"][1]["image_url"],second["image_url"])
        self.assertEqual(charges,["Consistent characters\n\ndraw kite","Consistent characters\n\ndraw cart","Consistent characters\n\ndraw cart"])
        self.assertEqual(uploads,["book-page-1.png","book-page-2.png"])

    async def test_single_attempt_never_cascades_on_failed_provider(self):
        hits=[]
        class Google:
            async def __aenter__(self): return self
            async def __aexit__(self,*args): pass
            async def post(self,url,json):
                hits.append(url)
                return SimpleNamespace(status_code=429,is_success=False,text="fixture")
        async def runware(*args,**kwargs):
            hits.append("runware")
            return None
        ns=dict(globals(),RUNWARE_API_KEY="mock",GEMINI_API_KEY="mock",call_runware_image=runware,
            httpx=SimpleNamespace(AsyncClient=lambda **kwargs:Google()),log=SimpleNamespace(warning=lambda *args:None))
        exec(source("backend/server.py","gemini_image"),ns)
        with self.assertRaises(HTTPException):
            await ns["gemini_image"]("draw kit","mock-ref",single_attempt=True)
        self.assertEqual(hits,["runware"])
        hits.clear()
        with self.assertRaises(HTTPException) as error:
            await ns["gemini_image"]("draw kite",single_attempt=True)
        self.assertEqual(error.exception.status_code,429)
        self.assertEqual(len(hits),1)
        self.assertIn("gemini-3.1-flash-image",hits[0])
        self.assertNotIn("imagen-",hits[0])


if __name__ == "__main__":
    unittest.main()
