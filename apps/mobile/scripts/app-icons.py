"""Draw the phone apps' icons and launch screens from the desktop icon's shapes
(apps/desktop/build/icon.svg).

    python3 apps/mobile/scripts/app-icons.py

Android: mipmap-*/ic_launcher.png, ic_launcher_round.png and ic_launcher_foreground.png (the
adaptive icon's white W, on the black background set in values/ic_launcher_background.xml), and
drawable*/splash.png. iOS: the 1024 px AppIcon (square and opaque; iOS rounds the corners) and
the Splash images. Needs Pillow. The output is committed; run it again only when the icon changes.
"""
from pathlib import Path

from PIL import Image, ImageDraw

# The W, in icon.svg's 100 x 100 box.
W = [
    [(18, 28), (33, 28), (45, 51), (37.5, 64)],
    [(41, 28), (59, 28), (50, 43.5)],
    [(67, 28), (82, 28), (62.5, 64), (55, 51)],
]
DENSITIES = {"mdpi": 1, "hdpi": 1.5, "xhdpi": 2, "xxhdpi": 3, "xxxhdpi": 4}
MOBILE = Path(__file__).resolve().parent.parent
RES = MOBILE / "android/app/src/main/res"
ASSETS = MOBILE / "ios/App/App/Assets.xcassets"
SS = 4  # drawn larger, then scaled down, for smooth edges


def draw_w(draw, size, box, origin=(0, 0)):
    scale = box / 100
    for poly in W:
        draw.polygon([(origin[0] + x * scale, origin[1] + y * scale) for x, y in poly], fill="white")


def legacy(px, round_):
    big = px * SS
    im = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    if round_:
        d.ellipse([0, 0, big - 1, big - 1], fill="black")
    else:
        d.rounded_rectangle([0, 0, big - 1, big - 1], radius=big * 0.2, fill="black")
    draw_w(d, big, big)
    return im.resize((px, px), Image.LANCZOS)


def foreground(px):
    # 108 dp canvas; the icon's 100-unit box fills the middle 72 dp, inside the 66 dp safe circle.
    big = px * SS
    im = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    box = big * 72 / 108
    draw_w(ImageDraw.Draw(im), big, box, ((big - box) / 2, (big - box) / 2))
    return im.resize((px, px), Image.LANCZOS)


for name, k in DENSITIES.items():
    out = RES / f"mipmap-{name}"
    out.mkdir(parents=True, exist_ok=True)
    legacy(round(48 * k), False).save(out / "ic_launcher.png", optimize=True)
    legacy(round(48 * k), True).save(out / "ic_launcher_round.png", optimize=True)
    foreground(round(108 * k)).save(out / "ic_launcher_foreground.png", optimize=True)
print("Wrote launcher icons to", RES)


# The launch screens (sizes as the Capacitor templates made them): the W on black, a fifth of the
# shorter side wide.
def splash(path):
    w, h = Image.open(path).size
    im = Image.new("RGB", (w * 2, h * 2), "black")
    box = min(w, h) * 2 * 0.3
    draw_w(ImageDraw.Draw(im), None, box, ((w * 2 - box) / 2, (h * 2 - box) / 2))
    im.resize((w, h), Image.LANCZOS).save(path, optimize=True)


for path in sorted(RES.glob("drawable*/splash.png")):
    splash(path)
print("Wrote the Android launch screens")

# iOS: one 1024 px icon, opaque (the App Store refuses transparency), square to the edges.
big = 1024 * SS
icon = Image.new("RGB", (big, big), "black")
draw_w(ImageDraw.Draw(icon), big, big)
icon.resize((1024, 1024), Image.LANCZOS).save(ASSETS / "AppIcon.appiconset/AppIcon-512@2x.png", optimize=True)
for path in sorted(ASSETS.glob("Splash.imageset/*.png")):
    splash(path)
print("Wrote the iOS icon and launch screens to", ASSETS)
