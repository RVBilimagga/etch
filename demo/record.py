"""Record the ETCH demo: drive the dashboard in step with the narration clips, then mux.

Usage: python demo/record.py [url]   (default: local static build on :4173)
Outputs demo/etch_demo.mp4 and README screenshots in docs/img/.
"""
import json
import subprocess
import sys
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
DEMO, IMG = ROOT / "demo", ROOT / "docs" / "img"
URL = sys.argv[1] if len(sys.argv) > 1 else "http://localhost:4173/"
W, H, GAP, LEAD = 1600, 900, 0.7, 1.0


def dur(p: Path) -> float:
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(p)],
                         capture_output=True, text=True).stdout
    return float(out)


def scroll(page, target, offset=0):
    js = """([t, o]) => { const top = t === 'top' ? 0 : document.getElementById(t).getBoundingClientRect().top
            + window.scrollY - 72 + o; window.scrollTo({ top, behavior: 'smooth' }) }"""
    page.evaluate(js, [target, offset])


def click(page, name):
    btn = page.get_by_role("button", name=name).first
    if btn.count():
        btn.click()


def shots(page):
    """README screenshots in both themes."""
    IMG.mkdir(parents=True, exist_ok=True)
    for theme in ("dark", "light"):
        page.get_by_role("radio", name=f"{theme.title()} theme").click()
        page.wait_for_timeout(1500)
        for name, target, off in [("hero", "top", 0), ("layout", "layout", 0), ("replay", "replay", 0),
                                  ("agent", "agent", 0), ("metrics", "metrics", 0)]:
            page.evaluate("([t]) => { const e = t === 'top' ? null : document.getElementById(t);"
                          " window.scrollTo(0, e ? e.getBoundingClientRect().top + window.scrollY - 64 : 0) }", [target])
            page.wait_for_timeout(1200)
            page.screenshot(path=str(IMG / f"{name}-{theme}.png"))
    page.get_by_role("radio", name="Dark theme").click()
    page.evaluate("window.scrollTo(0, 0)")
    page.wait_for_timeout(800)


def main():
    segs = json.loads((DEMO / "narration.json").read_text())
    for s in segs:
        s["dur"] = dur(DEMO / "voice" / f"{s['id']}.mp3")
    vids = DEMO / "frames"
    with sync_playwright() as pw:
        b = pw.chromium.launch(channel="chrome", args=["--enable-gpu", "--use-angle=swiftshader", "--force-color-profile=srgb"])
        # screenshots first, in a context that is not recorded
        ctx = b.new_context(viewport={"width": 1440, "height": 900}, device_scale_factor=2)
        p = ctx.new_page()
        p.goto(URL, wait_until="networkidle")
        p.wait_for_timeout(4000)
        shots(p)
        ctx.close()

        ctx = b.new_context(viewport={"width": W, "height": H}, record_video_dir=str(vids),
                            record_video_size={"width": W, "height": H}, color_scheme="dark")
        page = ctx.new_page()
        t_start = time.monotonic()
        page.goto(URL, wait_until="networkidle")
        page.get_by_role("radio", name="Dark theme").click()
        page.wait_for_timeout(4500)  # fonts, shader, entrance motion settle
        offset = time.monotonic() - t_start  # trim this much from the front of the video
        page.wait_for_timeout(LEAD * 1000)
        for s in segs:
            t0 = time.monotonic()
            sec = s["section"]
            if sec == "hero":
                scroll(page, "top")
            elif sec == "hero-figures":
                scroll(page, "top", 520)
            else:
                scroll(page, sec)
            if sec == "replay":
                page.wait_for_timeout(1500)
                click(page, "Start replay")
            if sec == "layout":
                page.wait_for_timeout(s["dur"] * 450)
                click(page, "Zoom to cells")
            if sec == "verilog":
                page.wait_for_timeout(s["dur"] * 500)
                page.mouse.move(W / 2, H / 2)
                page.mouse.wheel(0, 500)
            if sec == "agent":
                page.wait_for_timeout(s["dur"] * 550)
                scroll(page, "agent", 520)
            left = s["dur"] + GAP - (time.monotonic() - t0)
            page.wait_for_timeout(max(0, left) * 1000)
        page.wait_for_timeout(1500)
        video = Path(page.video.path())
        ctx.close()
        b.close()

    # narration track: lead-in silence, clips separated by GAP seconds of silence
    lst = DEMO / "frames" / "audio.txt"
    sil = DEMO / "frames" / "gap.mp3"
    lead = DEMO / "frames" / "lead.mp3"
    for path, t in ((sil, GAP), (lead, LEAD)):
        subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono", "-t", str(t),
                        "-c:a", "libmp3lame", "-b:a", "128k", str(path)], check=True)
    lines = [f"file '{lead.as_posix()}'"]
    for s in segs:
        lines += [f"file '{(DEMO / 'voice' / (s['id'] + '.mp3')).as_posix()}'", f"file '{sil.as_posix()}'"]
    lst.write_text("\n".join(lines))
    audio = DEMO / "frames" / "narration.m4a"
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", str(lst), "-c:a", "aac",
                    "-b:a", "192k", str(audio)], check=True)
    out = DEMO / "etch_demo.mp4"
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-ss", f"{offset:.2f}", "-i", str(video), "-i", str(audio),
                    "-map", "0:v", "-map", "1:a", "-vf", "scale=1920:1080:flags=lanczos,fps=30",
                    "-c:v", "libx264", "-preset", "slow", "-crf", "18", "-pix_fmt", "yuv420p",
                    "-c:a", "copy", "-shortest", "-movflags", "+faststart", str(out)], check=True)
    print("wrote", out, f"{dur(out):.1f}s")


if __name__ == "__main__":
    main()
