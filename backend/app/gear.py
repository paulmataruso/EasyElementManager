"""Hardware photos the user puts on this installation (one set for every device; kept in the data folder, never in
the repository). The frontend (components/gear) asks for a unit's photo by key, most specific first: the product-name
slug ("radio-2208-b48"), the model slug ("radio-2208"), then the family ("radio"); it falls back to the bundled,
freely licensed family photo and then to a silhouette.
"""
import re

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from fastapi.responses import FileResponse

from .config import DATA_DIR
from .devices import current_user, device_ctx

router = APIRouter(prefix="/api/gear-images", dependencies=[Depends(device_ctx)])

GEAR_DIR = DATA_DIR / "gear-images"
KEY = re.compile(r"[a-z0-9][a-z0-9-]{0,79}")
MAX_BYTES = 5 * 1024 * 1024
TYPES = {"png": "image/png", "jpg": "image/jpeg", "webp": "image/webp"}


def _kind(head: bytes) -> str | None:
    """Image type from the file's first bytes (the name and the browser's content type are not trusted)."""
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if head.startswith(b"\xff\xd8\xff"):
        return "jpg"
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "webp"
    return None


def _key(key: str) -> str:
    if not KEY.fullmatch(key):
        raise HTTPException(400, "bad key: lowercase letters, digits and '-'")
    return key


def _files(key: str):
    return [GEAR_DIR / f"{key}.{ext}" for ext in TYPES if (GEAR_DIR / f"{key}.{ext}").exists()]


@router.get("")
def gear_index():
    """{key: version} of the photos on this installation (version = file time, for cache busting)."""
    out = {}
    if GEAR_DIR.is_dir():
        for p in GEAR_DIR.iterdir():
            if p.suffix[1:] in TYPES and KEY.fullmatch(p.stem):
                out[p.stem] = str(int(p.stat().st_mtime))
    return out


@router.get("/{key}")
def gear_image(key: str):
    f = _files(_key(key))
    if not f:
        raise HTTPException(404, "no photo for this key")
    return FileResponse(f[0], media_type=TYPES[f[0].suffix[1:]],
                        headers={"X-Content-Type-Options": "nosniff", "Cache-Control": "private, max-age=86400",
                                 "Content-Security-Policy": "default-src 'none'"})


@router.post("/{key}")
def gear_upload(key: str, file: UploadFile = File(...), user: str = Depends(current_user)):
    key = _key(key)
    data = file.file.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise HTTPException(413, "photo too large (5 MB at most)")
    kind = _kind(data[:16])
    if kind is None:
        raise HTTPException(400, "not a PNG, JPEG or WebP image")
    GEAR_DIR.mkdir(parents=True, exist_ok=True)
    for old in _files(key):
        old.unlink()
    tmp = GEAR_DIR / f".{key}.upload"
    tmp.write_bytes(data)
    tmp.replace(GEAR_DIR / f"{key}.{kind}")
    return {"key": key, "type": TYPES[kind], "size": len(data), "index": gear_index()}


@router.delete("/{key}")
def gear_delete(key: str, user: str = Depends(current_user)):
    for f in _files(_key(key)):
        f.unlink()
    return {"ok": True, "index": gear_index()}
