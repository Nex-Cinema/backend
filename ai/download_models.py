"""Download only data/weights. Keep the optional local models out of the repo."""
import hashlib
import os
import tempfile
from pathlib import Path
from shutil import copyfileobj
from urllib.request import urlopen
from concurrent.futures import ThreadPoolExecutor

CACHE = Path(os.getenv("NEX_MODEL_DIR", Path.home() / ".cache" / "nex-cinema"))
VOICE = "vi_VN-vais1000-medium.onnx"
ARTIFACTS = {
    "pho": ("mrdoanit/PhoWhisper-small-ct2-int8", "b22e27c9824bf6b02149606be8c4411ceb5dd59f",
                ["config.json", "model.bin", "tokenizer.json", "vocabulary.json"]),
    "voice": ("rhasspy/piper-voices", "97f2183611472245675bc257b5849a85ad0e853e",
              [f"vi/vi_VN/vais1000/medium/{VOICE}{ext}" for ext in ("", ".json")]),
    "encoder": ("Xenova/paraphrase-multilingual-MiniLM-L12-v2", "2c4055b12046f11709e9df2c122e59ffbdc2f900",
                ["onnx/model_quantized.onnx", "tokenizer.json"]),
}


def matches(path, expected):
    if not path.is_file():
        return False
    digest = hashlib.sha256()
    with path.open('rb') as file:
        for chunk in iter(lambda: file.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest() == expected


def download(item):
    group, url, expected = item
    target = CACHE / group / Path(url).name
    if matches(target, expected):
        return
    print("Downloading", target.name, flush=True)
    target.parent.mkdir(parents=True, exist_ok=True)
    # A failed or interrupted transfer must never become the active model.
    with tempfile.TemporaryDirectory(dir=target.parent) as folder:
        tmp = Path(folder) / target.name
        with urlopen(url, timeout=120) as response, tmp.open("wb") as out:
            copyfileobj(response, out, 1024 * 1024)
        if not matches(tmp, expected):
            raise OSError(f"Unexpected checksum for {target.name}")
        tmp.replace(target)


if __name__ == "__main__":
    lines = Path(__file__).with_name('models.sha256').read_text(encoding='utf-8').splitlines()
    checksums = {filename: checksum for checksum, filename in (line.split() for line in lines)}
    jobs = [(group, f"https://huggingface.co/{repo}/resolve/{revision}/{filename}",
             checksums[f"{group}/{Path(filename).name}"])
            for group, (repo, revision, files) in ARTIFACTS.items() for filename in files]
    with ThreadPoolExecutor(max_workers=3) as pool:
        list(pool.map(download, jobs))
    print("Local models ready in", CACHE)
