"""Makes one short song with an installed OpenSing's own Python, ffmpeg and models, the way the helper does, for the
release test. The sound is a made-up tone, so no lyrics are found: this tests that the vocals are taken out and the
tracks are written, not the timing of the words.

    <the app's python> song.py <the app's helper folder>      (OPENSING_DATA set, the app's ffmpeg on the PATH)
"""
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, sys.argv[1])
import make  # noqa: E402

folder = Path(tempfile.mkdtemp())
clip = folder / "clip.wav"
subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=330:duration=30", "-f", "lavfi", "-i",
                "anoisesrc=d=30:a=0.05", "-filter_complex", "amix=inputs=2", "-ar", "44100", "-ac", "2", str(clip)], check=True)
make.make(folder / "song", lambda step: print("...", step, flush=True), clip, None, "Release test", "OpenSing")
made = sorted(p.name for p in (folder / "song").iterdir())
print("made:", ", ".join(made))
missing = [name for name in ("lead.m4a", "backing.m4a", "bvox.m4a", "lyrics.json") if name not in made]
sys.exit(f"missing: {missing}" if missing else 0)
