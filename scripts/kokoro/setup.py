"""Explicit, one-time online setup. Serving speech never downloads models."""
import ctypes.util
import json
import os
from pathlib import Path
import subprocess
import sys
import venv

ROOT = Path(__file__).resolve().parents[2]
HOME = ROOT / ".local-kokoro"
REVISION = "f3ff3571791e39611d31c381e3a41a3af07b4987"


def main():
    if not (3, 10) <= sys.version_info[:2] < (3, 14):
        raise SystemExit("Kokoro requires Python 3.10–3.13.")
    if not ctypes.util.find_library("espeak-ng"):
        raise SystemExit("Install the official espeak-ng package first (Ubuntu: sudo apt install espeak-ng).")
    python = HOME / "venv" / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    if not python.exists():
        venv.EnvBuilder(with_pip=True).create(HOME / "venv")
    env = {**os.environ, "HF_HOME": str(HOME / "cache"), "PIP_CACHE_DIR": str(HOME / "pip-cache"), "HF_HUB_DISABLE_TELEMETRY": "1"}
    def run(*args):
        subprocess.run([str(python), *args], env=env, check=True, cwd=ROOT)
    run("-m", "pip", "install", "torch==2.9.1", *(["--index-url", "https://download.pytorch.org/whl/cpu"] if sys.platform.startswith("linux") else []))
    run("-m", "pip", "install", "-r", str(ROOT / "scripts/kokoro/requirements.txt"))
    run("-m", "pip", "install", "https://github.com/explosion/spacy-models/releases/download/en_core_web_sm-3.8.0/en_core_web_sm-3.8.0-py3-none-any.whl")
    run("-c", "\n".join([
        "from huggingface_hub import hf_hub_download",
        "from pathlib import Path",
        "import shutil",
        f"target=Path({str(HOME / 'model')!r}); target.mkdir(parents=True,exist_ok=True)",
        "for name in ['config.json','kokoro-v1_0.pth','voices/af_heart.pt','README.md']:",
        f" source=hf_hub_download('hexgrad/Kokoro-82M',name,revision={REVISION!r})",
        " destination=target/name; destination.parent.mkdir(parents=True,exist_ok=True); shutil.copyfile(source,destination)",
    ]))
    # Record the actual resolved dependencies for reproducibility and support.
    freeze = subprocess.check_output([str(python), "-m", "pip", "freeze"], env=env, text=True)
    (HOME / "installed-requirements.txt").write_text(freeze)
    (HOME / "installation.json").write_text(json.dumps({"engine": "kokoro", "revision": REVISION, "voice": "af_heart", "speed": 1, "device": "cpu"}, indent=2))
    print("Kokoro prepared. Start: npm run speech:english")


if __name__ == "__main__":
    main()
