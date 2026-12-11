
import os
import re
import time
import json
import shutil
import secrets
import asyncio
import hmac

from pathlib import Path
from datetime import timedelta

from fastapi import (
    FastAPI,
    WebSocket,
    WebSocketDisconnect,
    HTTPException,
    UploadFile,
    File,
    Header
)

from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from livekit import api


# ==================================================
# HAMMEET BACKEND
# ==================================================

app = FastAPI(
    title="HAMMEET",
    description="Online Classroom Platform",
    version="2.1.0"
)

ASSET_DIR = Path(__file__).resolve().parent / "assets"
ASSET_DIR.mkdir(parents=True, exist_ok=True)
app.mount("/assets", StaticFiles(directory=str(ASSET_DIR)), name="assets")

MAX_PARTICIPANTS = 50
MAX_PUBLISHERS = 10
MAX_ROOMS = 250

MAX_CHAT_LENGTH = 500
CHAT_COOLDOWN = 5

MAX_WS_MESSAGE = 64_000

MAX_FILE_SIZE = 25 * 1024 * 1024
MAX_ROOM_STORAGE = 100 * 1024 * 1024
MAX_FILES_PER_ROOM = 60

ROOM_PATTERN = re.compile(r"^[A-Za-z0-9_-]{4,40}$")

FILE_ROOT = Path(
    os.getenv("UPLOAD_DIR", "/tmp/hammeet_uploads")
)

FILE_ROOT.mkdir(
    parents=True,
    exist_ok=True
)

rooms = {}

room_lock = asyncio.Lock()
ROOM_IDLE_TTL = 6 * 60 * 60


def new_room_state(teacher_token):
    return {
        "clients": {},
        "owner": None,
        "teacher_token": teacher_token,
        "created_at": time.monotonic(),
        "last_empty_at": None,
        "board": [],
        "board_objects": [],
        "board_history": [],
        "board_redo": [],
        "files": {},
        "chat_history": [],
        "active_presentation": {"type": "board"},
        "presentation_visible": True,
        "attendance": {}
    }


def prune_expired_rooms():
    now = time.monotonic()
    for room_id, room in list(rooms.items()):
        if room["clients"]:
            continue

        empty_since = room.get("last_empty_at")
        if empty_since is None:
            empty_since = room.get("created_at", now)

        if now - empty_since <= ROOM_IDLE_TTL:
            continue

        rooms.pop(room_id, None)
        folder = FILE_ROOT / room_id
        if folder.exists():
            try:
                shutil.rmtree(folder)
            except OSError:
                pass


# ==================================================
# UTILITIES
# ==================================================

def clean_name(value):

    value = str(value or "").strip()

    value = "".join(
        char for char in value
        if char.isprintable()
    )

    return value[:30] or "مهمان"


def valid_room_id(room_id):

    return bool(
        ROOM_PATTERN.fullmatch(room_id)
    )


def valid_point(value):

    try:

        value = float(value)

        if not 0 <= value <= 1:
            return None

        return value

    except (ValueError, TypeError):

        return None


async def safe_send(ws, data):

    try:

        await ws.send_json(data)
        return True

    except Exception:

        return False


async def broadcast(room, data, exclude=None):

    for client_id, client in list(
        room["clients"].items()
    ):

        if client_id == exclude:
            continue

        await safe_send(
            client["ws"],
            data
        )


def public_file(file_id, item):

    return {
        "file_id": file_id,
        "name": item["name"],
        "size": item["size"],
        "uploader": item["uploader"]
    }


def authenticate(room_id, session_key):

    room = rooms.get(room_id)

    if not room or not session_key:
        return None

    for client_id, client in room["clients"].items():

        if hmac.compare_digest(
            client["session_key"],
            session_key
        ):

            return client_id, client

    return None


# ==================================================
# SECURITY HEADERS
# ==================================================

@app.middleware("http")
async def add_security_headers(request, call_next):

    response = await call_next(request)

    response.headers["X-Content-Type-Options"] = "nosniff"

    response.headers["Referrer-Policy"] = "no-referrer"

    response.headers["Permissions-Policy"] = (
        "camera=(self), microphone=(self), "
        "display-capture=(self)"
    )

    response.headers["Cache-Control"] = "no-store"

    return response


# ==================================================
# FRONTEND
# ==================================================

@app.get("/")
async def home():

    file = Path(__file__).parent / "index.html"

    if not file.exists():

        raise HTTPException(
            status_code=500,
            detail="index.html not found"
        )

    return FileResponse(
        file,
        media_type="text/html"
    )


# ==================================================
# HEALTH CHECK
# ==================================================

@app.get("/health")
async def health():

    participants = sum(
        len(room["clients"])
        for room in rooms.values()
    )

    return {
        "status": "online",
        "application": "HAMMEET",
        "version": "2.0.0",
        "active_rooms": len(rooms),
        "participants": participants,
        "room_limit": MAX_PARTICIPANTS,
        "publisher_limit": MAX_PUBLISHERS
    }


# ==================================================
# CREATE ROOM
# ==================================================

@app.post("/api/rooms")
async def create_room():

    async with room_lock:
        prune_expired_rooms()

        if len(rooms) >= MAX_ROOMS:
            raise HTTPException(
                status_code=503,
                detail="ظرفیت ساخت کلاس تکمیل شده است."
            )

        room_id = secrets.token_urlsafe(9)
        while room_id in rooms:
            room_id = secrets.token_urlsafe(9)

        teacher_token = secrets.token_urlsafe(32)
        rooms[room_id] = new_room_state(teacher_token)

    return {
        "success": True,
        "room_id": room_id,
        "teacher_token": teacher_token
    }


# ==================================================
# LIVEKIT TOKEN MODEL
# ==================================================

class TokenRequest(BaseModel):

    room_id: str
    client_id: str
    session_key: str


# ==================================================
# LIVEKIT ACCESS TOKEN
# ==================================================

@app.post("/api/token")
async def create_livekit_token(data: TokenRequest):

    livekit_url = os.getenv(
        "LIVEKIT_URL",
        ""
    ).strip()

    livekit_key = os.getenv(
        "LIVEKIT_API_KEY",
        ""
    ).strip()

    livekit_secret = os.getenv(
        "LIVEKIT_API_SECRET",
        ""
    ).strip()

    if not all([
        livekit_url,
        livekit_key,
        livekit_secret
    ]):

        raise HTTPException(
            status_code=503,
            detail="تنظیمات سرویس رسانه هنوز تکمیل نشده است."
        )

    if not valid_room_id(data.room_id):

        raise HTTPException(
            status_code=400,
            detail="شناسه کلاس نامعتبر است."
        )

    async with room_lock:

        room = rooms.get(data.room_id)

        if not room:

            raise HTTPException(
                status_code=404,
                detail="کلاس پیدا نشد."
            )

        client = room["clients"].get(
            data.client_id
        )

        if not client:

            raise HTTPException(
                status_code=403,
                detail="کاربر دیگر در کلاس حضور ندارد."
            )

        if not hmac.compare_digest(
            client["session_key"],
            data.session_key
        ):

            raise HTTPException(
                status_code=403,
                detail="مجوز ورود نامعتبر است."
            )

        can_publish = client["can_publish"]

        username = client["name"]

    # صدور دسترسی محدود برای هر شرکت‌کننده
    grants = api.VideoGrants(

        room_join=True,

        room=data.room_id,

        can_publish=can_publish,

        can_subscribe=True,

        can_publish_data=True

    )

    token = (
        api.AccessToken(
            livekit_key,
            livekit_secret
        )
        .with_identity(data.client_id)
        .with_name(username)
        .with_ttl(timedelta(hours=3))
        .with_grants(grants)
        .to_jwt()
    )

    return {
        "url": livekit_url,
        "token": token,
        "can_publish": can_publish
    }


# ==================================================
# WEBSOCKET CLASSROOM
# ==================================================

@app.websocket("/ws/{room_id}")
async def classroom_socket(
    websocket: WebSocket,
    room_id: str
):

    await websocket.accept()

    if not valid_room_id(room_id):

        await safe_send(
            websocket,
            {
                "type": "error",
                "message": "شناسه کلاس نامعتبر است."
            }
        )

        await websocket.close(code=1008)
        return

    username = clean_name(
        websocket.query_params.get("name")
    )
    teacher_token = websocket.query_params.get("teacher_token", "").strip()

    client_id = secrets.token_urlsafe(12)

    session_key = secrets.token_urlsafe(32)

    room = None
    joined = False
    role_updates = []

    # ----------------------------------------------
    # REGISTER PARTICIPANT
    # ----------------------------------------------

    async with room_lock:

        prune_expired_rooms()
        room = rooms.get(room_id)

        if room is None:
            await safe_send(
                websocket,
                {
                    "type": "error",
                    "message": "کلاس پیدا نشد یا اعتبار آن به پایان رسیده است."
                }
            )
            await websocket.close(code=1008)
            return

        clients = room["clients"]

        if len(clients) >= MAX_PARTICIPANTS:

            await safe_send(
                websocket,
                {
                    "type": "error",
                    "message": "این کلاس به ظرفیت ۵۰ نفر رسیده است."
                }
            )

            await websocket.close(code=1008)
            return

        # Only the unguessable token returned by room creation can grant
        # the teacher role. Entering first with a room code is not enough.
        is_creator = bool(
            teacher_token
            and room.get("teacher_token")
            and hmac.compare_digest(room["teacher_token"], teacher_token)
        )

        role = "teacher" if is_creator else "student"

        if is_creator:
            previous_owner_id = room.get("owner")
            if previous_owner_id and previous_owner_id in clients:
                previous_owner = clients[previous_owner_id]
                previous_owner["role"] = "student"
                previous_owner["can_publish"] = False
                previous_owner["permissions"] = {
                    "microphone": False,
                    "camera": False,
                    "board_write": False,
                    "file_upload": False,
                    "screen_share": False,
                    "chat": True,
                    "raise_hand": False
                }
                role_updates.append({
                    "type": "role_changed",
                    "id": previous_owner_id,
                    "role": "student",
                    "can_publish": False,
                    "permissions": previous_owner["permissions"]
                })

            room["owner"] = client_id

        # Students receive no publishing or management permissions by default.
        can_publish = is_creator

        client = {
            "ws": websocket,
            "name": username,
            "session_key": session_key,
            "role": role,
            "can_publish": can_publish,
            "permissions": {
                "microphone": is_creator,
                "camera": is_creator,
                "board_write": is_creator,
                "file_upload": is_creator,
                "screen_share": is_creator,
                "chat": True,
                "raise_hand": is_creator
            },
            "last_chat": 0
        }

        clients[client_id] = client
        room["last_empty_at"] = None
        joined = True

        # اطلاعات اولیه کاربر
        participant_list = [
            {
                "id": cid,
                "name": item["name"],
                "role": item["role"],
                "can_publish": item["can_publish"],
                "permissions": item.get("permissions", {})
            }

            for cid, item in clients.items()
        ]

        initial_data = {
            "type": "joined",
            "client_id": client_id,
            "session_key": session_key,
            "room_id": room_id,
            "role": role,
            "can_publish": can_publish,
            "participants": participant_list,
            "board": room["board"],
            "board_objects": room.get("board_objects", []),
            "chat_history": room["chat_history"],
            "files": [
                public_file(fid, item)
                for fid, item in room["files"].items()
            ],
            "active_presentation": room.get("active_presentation"),
            "presentation_visible": room.get("presentation_visible", True),
            "attendance": room.get("attendance", {})
        }

    # ----------------------------------------------
    # SEND INITIAL DATA
    # ----------------------------------------------

    await safe_send(
        websocket,
        initial_data
    )

    # ----------------------------------------------
    # ANNOUNCE NEW PARTICIPANT
    # ----------------------------------------------

    await broadcast(
        room,
        {
            "type": "peer_joined",
            "id": client_id,
            "name": username,
            "role": role,
            "can_publish": can_publish,
            "permissions": client.get("permissions", {})
        },
        exclude=client_id
    )

    for update in role_updates:
        await broadcast(room, update, exclude=client_id)

    try:

        # ==========================================
        # MAIN MESSAGE LOOP
        # ==========================================

        while True:

            raw = await websocket.receive_text()

            if len(raw) > MAX_WS_MESSAGE:

                await safe_send(
                    websocket,
                    {
                        "type": "error",
                        "message": "پیام بیش از اندازه بزرگ است."
                    }
                )

                continue

            try:

                message = json.loads(raw)

            except json.JSONDecodeError:

                continue

            if not isinstance(message, dict):
                continue

            kind = message.get("type")

            # --------------------------------------
            # HEARTBEAT
            # --------------------------------------

            if kind == "ping":

                await safe_send(
                    websocket,
                    {"type": "pong"}
                )

            # --------------------------------------
            # CHAT
            # --------------------------------------

            elif kind == "chat":

                # پیام‌رسانی از امکانات پایهٔ همهٔ اعضای کلاس است.
                text = str(
                    message.get("text", "")
                ).strip()

                if not text:
                    continue

                text = text[:MAX_CHAT_LENGTH]

                now = time.monotonic()

                remaining = (
                    CHAT_COOLDOWN
                    - (now - client["last_chat"])
                )

                if remaining > 0:

                    await safe_send(
                        websocket,
                        {
                            "type": "error",
                            "code": "CHAT_COOLDOWN",
                            "retry_after": max(
                                1,
                                int(remaining) + 1
                            ),
                            "message": (
                                "برای ارسال پیام بعدی "
                                "باید ۵ ثانیه صبر کنی."
                            )
                        }
                    )

                    continue

                client["last_chat"] = now

                chat_message = {
                    "type": "chat",
                    "from": client_id,
                    "name": username,
                    "text": text,
                    "timestamp": int(time.time())
                }

                room["chat_history"].append(
                    chat_message
                )

                room["chat_history"] = (
                    room["chat_history"][-100:]
                )

                await broadcast(
                    room,
                    chat_message
                )

            # --------------------------------------
            # BOARD: BEGIN STROKE
            # --------------------------------------

            elif kind == "class_event":
                event = message.get("event")
                if not isinstance(event, dict):
                    continue
                event_type = str(event.get("type", ""))
                allowed_events = {"prompt", "prompt-close", "answer", "poll-vote", "anonymous-question", "reaction", "raise-hand"}
                if event_type not in allowed_events:
                    continue
                if event_type in {"prompt", "prompt-close"} and client["role"] != "teacher":
                    continue
                if event_type in {"anonymous-question", "reaction", "raise-hand"} and not client.get("permissions", {}).get("raise_hand", False):
                    await safe_send(websocket, {"type": "error", "message": "این قابلیت هنوز از طرف مدرس برای شما فعال نشده است."})
                    continue
                if event_type == "anonymous-question":
                    now = time.monotonic()
                    last = client.get("last_anonymous_question", 0)
                    if now - last < 120:
                        await safe_send(websocket, {"type": "error", "message": "برای ارسال سؤال ناشناس بعدی باید دو دقیقه صبر کنید."})
                        continue
                    client["last_anonymous_question"] = now
                clean_event = {k: v for k, v in event.items() if k in {"type", "id", "kind", "text", "options", "choice", "reaction"}}
                clean_event["name"] = "ناشناس" if event_type == "anonymous-question" else client["name"]
                await broadcast(room, {"type": "class_event", "event": clean_event, "from": client_id, "role": client["role"]})

            elif kind == "permission_set":
                if client["role"] != "teacher":
                    await safe_send(websocket, {"type": "error", "message": "فقط مدرس می‌تواند مجوزها را تغییر دهد."})
                    continue
                target_id = str(message.get("target_id", ""))
                permission = str(message.get("permission", ""))
                allowed = bool(message.get("allowed"))
                if permission not in {"microphone", "camera", "board_write", "file_upload", "screen_share", "raise_hand"}:
                    continue
                target = room["clients"].get(target_id)
                if not target or target.get("role") == "teacher":
                    continue
                target.setdefault("permissions", {})[permission] = allowed
                if permission in {"microphone", "camera", "screen_share"}:
                    target["can_publish"] = any(target["permissions"].get(k, False) for k in ("microphone", "camera", "screen_share"))
                update = {"type": "permission_update", "id": target_id, "permission": permission, "allowed": allowed, "permissions": target["permissions"], "can_publish": target["can_publish"]}
                await broadcast(room, update)
                await safe_send(target["ws"], update)

            elif kind == "presentation_set":
                if client["role"] != "teacher":
                    continue
                presentation = message.get("presentation")
                if not isinstance(presentation, dict):
                    continue
                ptype = presentation.get("type")
                if ptype not in {"board", "file", "page"}:
                    continue
                if ptype == "file" and presentation.get("file_id") not in room["files"]:
                    continue
                if ptype == "page":
                    current = room.get("active_presentation") or {}
                    if current.get("type") != "file" or current.get("kind") != "pdf":
                        continue
                    presentation = {**current, "page": max(1, min(500, int(presentation.get("page", 1))))}
                room["active_presentation"] = presentation
                room["presentation_visible"] = True
                await broadcast(room, {"type": "presentation_update", "presentation": presentation})

            elif kind == "presentation_visibility_set":
                if client["role"] != "teacher":
                    continue
                visible = bool(message.get("visible", True))
                room["presentation_visible"] = visible
                await broadcast(room, {
                    "type": "presentation_visibility_update",
                    "visible": visible
                })

            elif kind == "attendance_mark":
                if client["role"] != "teacher":
                    continue
                target_id = str(message.get("target_id", ""))
                status = str(message.get("status", ""))
                if status not in {"present", "absent"} or target_id not in room["clients"]:
                    continue
                day = time.strftime("%Y-%m-%d")
                room.setdefault("attendance", {}).setdefault(day, {})[target_id] = {
                    "name": room["clients"][target_id]["name"], "status": status
                }
                await broadcast(room, {"type": "attendance_update", "date": day, "records": room["attendance"][day]})

            elif kind == "board_object_add":

                if not (client["role"] == "teacher" or client.get("permissions", {}).get("board_write", False)):
                    await safe_send(websocket, {"type": "error", "message": "اجازه افزودن محتوا روی تخته را ندارید."})
                    continue

                obj = message.get("object")
                if not isinstance(obj, dict):
                    continue

                object_kind = str(obj.get("kind", ""))
                if object_kind not in {"text", "sticky"}:
                    continue

                object_id = str(obj.get("id", ""))
                if not re.fullmatch(r"[A-Za-z0-9_-]{1,60}", object_id):
                    continue

                x = valid_point(obj.get("x"))
                y = valid_point(obj.get("y"))
                if x is None or y is None:
                    continue

                object_text = str(obj.get("text", "")).strip()[:500]
                if not object_text:
                    continue

                color = str(obj.get("color", "#2878d0"))
                if not re.fullmatch(r"#[0-9a-fA-F]{6}", color):
                    color = "#2878d0"

                objects = room.setdefault("board_objects", [])
                if len(objects) >= 200:
                    await safe_send(websocket, {"type": "error", "message": "تعداد یادداشت‌های تخته به حد مجاز رسیده است."})
                    continue

                saved_object = {
                    "id": object_id,
                    "kind": object_kind,
                    "x": x,
                    "y": y,
                    "text": object_text,
                    "color": color
                }
                objects.append(saved_object)
                room.setdefault("board_history", []).append({"kind": "object", "id": object_id})
                room.setdefault("board_redo", []).clear()
                await broadcast(room, {"type": "board_object_add", "object": saved_object})

            elif kind == "board_undo":

                if client["role"] != "teacher":
                    await safe_send(websocket, {"type": "error", "message": "فقط مدرس می‌تواند آخرین تغییر تخته را برگرداند."})
                    continue

                history = room.setdefault("board_history", [])
                if history:
                    last = history.pop()
                    collection = room["board"] if last.get("kind") == "stroke" else room.setdefault("board_objects", [])
                    index = next((i for i, item in enumerate(collection) if item.get("id") == last.get("id")), None)
                    if index is not None:
                        removed = collection.pop(index)
                        room.setdefault("board_redo", []).append({"kind": last.get("kind"), "item": removed})
                        await broadcast(room, {
                            "type": "board_state",
                            "board": room["board"],
                            "board_objects": room.get("board_objects", [])
                        })

            elif kind == "board_redo":

                if client["role"] != "teacher":
                    await safe_send(websocket, {"type": "error", "message": "فقط مدرس می‌تواند تغییر تخته را دوباره اعمال کند."})
                    continue

                redo = room.setdefault("board_redo", [])
                if redo:
                    action = redo.pop()
                    item = action.get("item", {})
                    if action.get("kind") == "stroke":
                        room["board"].append(item)
                    else:
                        room.setdefault("board_objects", []).append(item)
                    room.setdefault("board_history", []).append({"kind": action.get("kind"), "id": item.get("id")})
                    await broadcast(room, {
                        "type": "board_state",
                        "board": room["board"],
                        "board_objects": room.get("board_objects", [])
                    })

            elif kind == "board_begin":

                if not (client["role"] == "teacher" or client.get("permissions", {}).get("board_write", False)):

                    await safe_send(
                        websocket,
                        {
                            "type": "error",
                            "message": (
                                "فقط مدیر کلاس اجازه "
                                "نوشتن روی تخته را دارد."
                            )
                        }
                    )

                    continue

                stroke = message.get("stroke", {})

                if not isinstance(stroke, dict):
                    continue

                stroke_id = str(
                    stroke.get("id", "")
                )

                color = str(
                    stroke.get("color", "#29245f")
                )

                if not re.fullmatch(
                    r"[A-Za-z0-9_-]{1,60}",
                    stroke_id
                ):
                    continue

                if not re.fullmatch(
                    r"#[0-9a-fA-F]{6}",
                    color
                ):
                    color = "#29245f"

                points = stroke.get("points", [])

                if not isinstance(points, list):
                    continue

                if not points or len(points) > 2:
                    continue

                first = points[0]

                if not isinstance(first, dict):
                    continue

                x = valid_point(first.get("x"))
                y = valid_point(first.get("y"))

                if x is None or y is None:
                    continue

                try:

                    width = float(
                        stroke.get("width", 4)
                    )

                except (ValueError, TypeError):

                    width = 4

                width = max(
                    1,
                    min(30, width)
                )

                saved_stroke = {
                    "id": stroke_id,
                    "color": color,
                    "width": width,
                    "erase": bool(
                        stroke.get("erase", False)
                    ),
                    "points": [
                        {"x": x, "y": y}
                    ]
                }

                room["board"].append(
                    saved_stroke
                )
                room.setdefault("board_history", []).append({"kind": "stroke", "id": stroke_id})
                room.setdefault("board_redo", []).clear()

                # محدودیت حافظه تخته
                if len(room["board"]) > 400:
                    room["board"] = room["board"][-400:]

                await broadcast(
                    room,
                    {
                        "type": "board_begin",
                        "stroke": saved_stroke
                    },
                    exclude=client_id
                )

            # --------------------------------------
            # BOARD: POINT
            # --------------------------------------

            elif kind == "board_point":

                if not (client["role"] == "teacher" or client.get("permissions", {}).get("board_write", False)):
                    continue

                stroke_id = str(
                    message.get("id", "")
                )

                x = valid_point(
                    message.get("x")
                )

                y = valid_point(
                    message.get("y")
                )

                if x is None or y is None:
                    continue

                target = None

                for stroke in reversed(room["board"]):

                    if stroke["id"] == stroke_id:
                        target = stroke
                        break

                if target is None:
                    continue

                if len(target["points"]) >= 1500:
                    continue

                point = {
                    "x": x,
                    "y": y
                }

                target["points"].append(point)

                await broadcast(
                    room,
                    {
                        "type": "board_point",
                        "id": stroke_id,
                        "x": x,
                        "y": y
                    },
                    exclude=client_id
                )

            # --------------------------------------
            # BOARD: END STROKE
            # --------------------------------------

            elif kind == "board_end":

                if not (client["role"] == "teacher" or client.get("permissions", {}).get("board_write", False)):
                    continue

                await broadcast(
                    room,
                    {
                        "type": "board_end",
                        "id": str(message.get("id", ""))
                    },
                    exclude=client_id
                )

            # --------------------------------------
            # BOARD: CLEAR
            # --------------------------------------

            elif kind == "board_clear":

                if not (client["role"] == "teacher" or client.get("permissions", {}).get("board_write", False)):
                    continue

                room["board"].clear()
                room.setdefault("board_objects", []).clear()
                room.setdefault("board_history", []).clear()
                room.setdefault("board_redo", []).clear()

                await broadcast(
                    room,
                    {
                        "type": "board_clear"
                    },
                    exclude=client_id
                )

            # --------------------------------------
            # UNKNOWN MESSAGE
            # --------------------------------------

            else:

                continue

    except WebSocketDisconnect:

        pass

    except Exception as error:

        print(
            "HAMMEET SOCKET ERROR:",
            type(error).__name__
        )

    finally:

        # ==========================================
        # REMOVE PARTICIPANT
        # ==========================================

        if joined:

            role_changed = None
            promoted_media = None
            empty_room = False

            async with room_lock:

                current_room = rooms.get(room_id)

                if current_room:

                    removed = current_room[
                        "clients"
                    ].pop(client_id, None)

                    if removed:

                        # انتقال مدیریت به قدیمی‌ترین عضو
                        if current_room["owner"] == client_id:

                            if current_room["clients"]:

                                new_owner_id = next(
                                    iter(current_room["clients"])
                                )

                                new_owner = current_room[
                                    "clients"
                                ][new_owner_id]

                                new_owner["role"] = "teacher"
                                new_owner["can_publish"] = True
                                new_owner["permissions"] = {
                                    "microphone": True, "camera": True,
                                    "board_write": True, "file_upload": True,
                                    "screen_share": True, "chat": True, "raise_hand": True
                                }

                                current_room["owner"] = (
                                    new_owner_id
                                )

                                role_changed = {
                                    "type": "role_changed",
                                    "id": new_owner_id,
                                    "name": new_owner["name"],
                                    "role": "teacher",
                                    "can_publish": new_owner["can_publish"],
                                    "permissions": new_owner["permissions"]
                                }

                            else:

                                current_room["owner"] = None

                        # آزاد شدن جایگاه انتشار
                        if removed["can_publish"]:

                            for next_id, next_client in (
                                current_room["clients"].items()
                            ):

                                if not next_client["can_publish"]:

                                    next_client[
                                        "can_publish"
                                    ] = True

                                    promoted_media = {
                                        "ws": next_client["ws"],
                                        "id": next_id
                                    }

                                    break

                        empty_room = not current_room["clients"]

                        if empty_room:
                            # Keep the room reservation briefly so the creator
                            # can refresh or reconnect with the private token.
                            current_room["last_empty_at"] = time.monotonic()

            # اطلاع خروج
            if not empty_room:

                await broadcast(
                    room,
                    {
                        "type": "peer_left",
                        "id": client_id,
                        "name": username
                    }
                )

                if role_changed:

                    await broadcast(
                        room,
                        role_changed
                    )

                if promoted_media:

                    await safe_send(
                        promoted_media["ws"],
                        {
                            "type": "media_slot_granted",
                            "id": promoted_media["id"]
                        }
                    )




# ==================================================
# FILE UPLOAD
# ==================================================

@app.post("/api/files/{room_id}")
async def upload_class_file(
    room_id: str,
    file: UploadFile = File(...),
    x_session_key: str = Header(
        default="",
        alias="X-Session-Key"
    )
):

    if not valid_room_id(room_id):

        raise HTTPException(
            status_code=400,
            detail="شناسه کلاس نامعتبر است."
        )

    async with room_lock:

        room = rooms.get(room_id)

        authenticated = authenticate(
            room_id,
            x_session_key
        )

        if not room or not authenticated:

            raise HTTPException(
                status_code=403,
                detail="برای ارسال فایل باید عضو کلاس باشی."
            )

        client_id, client = authenticated
        if not (client["role"] == "teacher" or client.get("permissions", {}).get("file_upload", False)):
            raise HTTPException(status_code=403, detail="مدرس هنوز اجازه بارگذاری فایل نداده است.")

        if len(room["files"]) >= MAX_FILES_PER_ROOM:

            raise HTTPException(
                status_code=400,
                detail="تعداد فایل‌های این کلاس به حد مجاز رسیده است."
            )

        current_storage = sum(
            item["size"]
            for item in room["files"].values()
        )

        uploader_name = client["name"]

    original_name = str(
        file.filename or "shared-file"
    )

    # حذف مسیرهای احتمالی از نام فایل
    original_name = (
        original_name
        .replace("\\", "/")
        .split("/")[-1]
    )

    original_name = "".join(
        char
        for char in original_name
        if char.isprintable()
    )[:150]

    if not original_name:
        original_name = "shared-file"

    file_id = secrets.token_urlsafe(18)

    folder = FILE_ROOT / room_id
    folder.mkdir(
        parents=True,
        exist_ok=True
    )

    destination = folder / file_id

    size = 0

    try:

        with open(destination, "wb") as output:

            while True:

                chunk = await file.read(
                    1024 * 1024
                )

                if not chunk:
                    break

                size += len(chunk)

                if size > MAX_FILE_SIZE:

                    raise HTTPException(
                        status_code=413,
                        detail="حداکثر حجم هر فایل ۲۵ مگابایت است."
                    )

                if current_storage + size > MAX_ROOM_STORAGE:

                    raise HTTPException(
                        status_code=413,
                        detail="فضای اشتراک فایل این کلاس تکمیل شده است."
                    )

                output.write(chunk)

        if size == 0:

            raise HTTPException(
                status_code=400,
                detail="فایل خالی است."
            )

    except Exception:

        try:
            destination.unlink(missing_ok=True)
        except Exception:
            pass

        raise

    finally:

        await file.close()

    file_info = {
        "name": original_name,
        "size": size,
        "uploader": uploader_name,
        "path": str(destination)
    }

    async with room_lock:

        room = rooms.get(room_id)

        if not room or client_id not in room["clients"] or not (room["clients"][client_id]["role"] == "teacher" or room["clients"][client_id].get("permissions", {}).get("file_upload", False)):

            destination.unlink(missing_ok=True)

            raise HTTPException(
                status_code=403,
                detail="کاربر از کلاس خارج شده است."
            )

        room["files"][file_id] = file_info

    public_info = public_file(
        file_id,
        file_info
    )

    await broadcast(
        room,
        {
            "type": "file_shared",
            "file": public_info
        }
    )

    return {
        "success": True,
        "file": public_info
    }


# ==================================================
# FILE DOWNLOAD
# ==================================================

@app.get("/api/files/{room_id}/{file_id}")
async def download_class_file(
    room_id: str,
    file_id: str,
    x_session_key: str = Header(
        default="",
        alias="X-Session-Key"
    )
):

    if not valid_room_id(room_id):

        raise HTTPException(
            status_code=400,
            detail="شناسه کلاس نامعتبر است."
        )

    async with room_lock:

        room = rooms.get(room_id)

        authenticated = authenticate(
            room_id,
            x_session_key
        )

        if not room or not authenticated:

            raise HTTPException(
                status_code=403,
                detail="برای دریافت فایل باید عضو کلاس باشی."
            )

        file_info = room["files"].get(file_id)

        if not file_info:

            raise HTTPException(
                status_code=404,
                detail="فایل پیدا نشد."
            )

        file_path = Path(
            file_info["path"]
        )

        file_name = file_info["name"]

    if not file_path.is_file():

        raise HTTPException(
            status_code=404,
            detail="فایل دیگر در دسترس نیست."
        )

    return FileResponse(
        path=file_path,
        filename=file_name,
        media_type="application/octet-stream",
        headers={
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store"
        }
    )


# ==================================================
# ENs
# ==================================================



# ==================================================
# ATTENDANCE REPORT (CSV compatible with Excel)
# ==================================================
from fastapi.responses import StreamingResponse
import csv
import io

@app.get("/api/attendance/{room_id}")
async def attendance_report(room_id: str, x_session_key: str = Header(default="", alias="X-Session-Key")):
    if not valid_room_id(room_id):
        raise HTTPException(status_code=400, detail="شناسه کلاس نامعتبر است.")
    async with room_lock:
        room = rooms.get(room_id)
        auth = authenticate(room_id, x_session_key)
        if not room or not auth or auth[1]["role"] != "teacher":
            raise HTTPException(status_code=403, detail="فقط مدرس می‌تواند گزارش حضور را دریافت کند.")
        return {"attendance": room.get("attendance", {}), "participants": [{"id": cid, "name": c["name"]} for cid, c in room["clients"].items()]}

@app.get("/api/attendance/{room_id}/export.csv")
async def attendance_export_csv(room_id: str, x_session_key: str = Header(default="", alias="X-Session-Key")):
    data = await attendance_report(room_id, x_session_key)
    output = io.StringIO()
    writer = csv.writer(output)
    writer.writerow(["date", "student", "status"])
    for day, records in data["attendance"].items():
        for record in records.values():
            writer.writerow([day, record.get("name", ""), "present" if record.get("status") == "present" else "absent"])
    content = "\ufeff" + output.getvalue()
    return StreamingResponse(iter([content]), media_type="text/csv; charset=utf-8", headers={"Content-Disposition": 'attachment; filename="attendance-report.csv"'})
