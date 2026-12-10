"""Song history: keeps a time-limited list of sung songs per singer name in the add-on's own data.

Opt-in by the host (off by default), with a configurable retention window, optional PIN requirement, and Clear button.
"""
import hashlib
import threading
import time
from collections import deque

RETENTION_CHOICES = [
    {"value": "forever", "label": "Forever"},
    {"value": "1", "label": "1 day"},
    {"value": "7", "label": "1 week"},
    {"value": "30", "label": "1 month"},
    {"value": "90", "label": "3 months"},
]
DEFAULT_DAYS = "forever"
MAX_PER_SINGER = 25
PIN_MIN = 4
PIN_TRIES, PIN_WINDOW = 5, 300.0


def setup(opensing):
    lock = threading.Lock()
    settings = opensing.settings
    bad_tries = {}

    def pin_hash(name_key, pin):
        return hashlib.sha256(f"{name_key}:{pin}".encode("utf-8")).hexdigest()

    def check_rate(name_key):
        now = time.monotonic()
        tries = bad_tries.setdefault(name_key, deque())
        while tries and now - tries[0] > PIN_WINDOW:
            tries.popleft()
        if len(tries) >= PIN_TRIES:
            raise opensing.Problem("Too many wrong PINs. Wait a few minutes.")

    def retention_days(raw=None):
        val = str(raw if raw is not None else settings.get("days", DEFAULT_DAYS))
        if val == "forever":
            return None
        return int(val) if val in {"1", "7", "30", "90"} else None

    def prune(entries, days):
        if days is None:
            return list(entries)
        cutoff = time.time() - days * 86400
        return [e for e in entries if e.get("at", 0) >= cutoff]

    def load_history():
        data = settings.all()
        days = retention_days(data.get("days"))
        raw = data.get("history") or {}
        cleaned = {}
        changed = False
        for key, items in raw.items():
            kept = prune(items, days)[:MAX_PER_SINGER]
            if len(kept) != len(items):
                changed = True
            if kept:
                cleaned[key] = kept
        if changed:
            settings.set("history", cleaned)
        return cleaned

    def on_ended(entry):
        if entry.get("how") != "sung":
            return
        with lock:
            if not settings.get("enabled", False):
                return
            singer = (entry.get("singer") or "").strip()
            if not singer:
                return
            history = load_history()
            key = singer.lower()
            items = [e for e in history.get(key, []) if e.get("song") != entry.get("song")]
            items.insert(0, {
                "song": entry.get("song", ""),
                "title": entry.get("title", ""),
                "artist": entry.get("artist", ""),
                "at": int(time.time()),
            })
            history[key] = items[:MAX_PER_SINGER]
            settings.set("history", history)

    opensing.on("song_ended", on_ended)

    def show_history(values, guest):
        name = (guest.get("name") or "").strip()
        if not name:
            raise opensing.Problem("Enter your name first.")
        key = name.lower()
        pin = str((values or {}).get("pin") or "").strip()
        with lock:
            if not settings.get("enabled", False):
                return "Song history is currently switched off by the host."
            if settings.get("require_pin", False):
                pins = settings.get("pins") or {}
                saved = pins.get(key)
                if not saved:
                    return f"No PIN set for {name} yet. Enter a PIN ({PIN_MIN}+ characters) and tap Set PIN."
                check_rate(key)
                if not pin or pin_hash(key, pin) != saved:
                    bad_tries.setdefault(key, deque()).append(time.monotonic())
                    raise opensing.Problem("Wrong PIN.")
            items = load_history().get(key, [])
        if not items:
            return f"No recent songs recorded for {name}."
        recent = ", ".join(
            f"{i['title']} ({i['artist']})" if i.get("artist") else i["title"]
            for i in items[:8]
        )
        extra = f" (+{len(items) - 8} more)" if len(items) > 8 else ""
        return f"Recent songs for {name}: {recent}{extra}"

    def set_pin(values, guest):
        name = (guest.get("name") or "").strip()
        if not name:
            raise opensing.Problem("Enter your name first.")
        key = name.lower()
        pin = str((values or {}).get("pin") or "").strip()
        if len(pin) < PIN_MIN:
            raise opensing.Problem(f"PIN must be at least {PIN_MIN} characters.")
        with lock:
            if not settings.get("enabled", False):
                return "Song history is currently switched off by the host."
            pins = dict(settings.get("pins") or {})
            if key in pins and pins[key] != pin_hash(key, pin):
                raise opensing.Problem(f"A PIN is already set for {name}. Ask the host to clear history to reset it.")
            pins[key] = pin_hash(key, pin)
            settings.set("pins", pins)
        return f"PIN saved for {name}. Tap View my history to see your songs."

    opensing.guest_card(
        "My song history",
        note="See the songs you've sung recently (kept only for the host's chosen time limit).",
        fields=[{"name": "pin", "label": "PIN", "kind": "text", "placeholder": "4+ characters (when required)"}],
        actions=[
            {"name": "show", "label": "View my history", "run": show_history, "primary": True},
            {"name": "set_pin", "label": "Set PIN", "run": set_pin},
        ],
    )

    def save(values):
        enabled = bool(values.get("enabled", False))
        require_pin = bool(values.get("require_pin", False))
        days = str(values.get("days") or DEFAULT_DAYS)
        if days not in {"forever", "1", "7", "30", "90"}:
            days = DEFAULT_DAYS
        with lock:
            settings.set("enabled", enabled)
            settings.set("require_pin", require_pin)
            settings.set("days", days)
            load_history()
        kept = "kept forever" if days == "forever" else f"kept for {days} day{'s' if days != '1' else ''}"
        return f"Song history {'enabled' if enabled else 'disabled'} ({kept}, PIN {'required' if require_pin else 'optional'})."

    def clear(_values):
        with lock:
            settings.set("history", {})
            settings.set("pins", {})
            bad_tries.clear()
        return "Cleared all saved song history and PINs."

    def status():
        with lock:
            data = settings.all()
            enabled = bool(data.get("enabled", False))
            require_pin = bool(data.get("require_pin", False))
            days_num = retention_days(data.get("days"))
            days = "forever" if days_num is None else str(days_num)
            history = load_history()
            count = sum(len(v) for v in history.values())
        state = f"On · {count} song{'s' if count != 1 else ''} saved{' · PIN required' if require_pin else ''}" if enabled else "Off"
        return {"text": state, "values": {"enabled": enabled, "require_pin": require_pin, "days": days}}

    opensing.card(
        note="Keeps a time-limited list of songs each guest has sung, in this add-on's own data.",
        fields=[
            {"name": "enabled", "label": "Record singer history", "kind": "switch"},
            {"name": "require_pin", "label": "Require a PIN to view history", "kind": "switch"},
            {"name": "days", "label": "Keep history for", "kind": "choice", "options": RETENTION_CHOICES},
        ],
        actions=[
            {"name": "save", "label": "Save", "run": save, "primary": True},
            {"name": "clear", "label": "Clear all history", "run": clear},
        ],
        status=status,
    )
