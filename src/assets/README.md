# Assets

## App icon

The Meethu mark: a dark teal tile (#07201F → #0B3B38) with a mint quote (#E8FFF8) and a smaller coral echo quote (#FF7A59) tucked behind it. The echo is the parrot repeating what it hears.

Source files live in `brand/`:

- `brand/meethu-icon.svg`: master vector (same as `logo.svg`)
- `brand/meethu-icon-1024.png`: master raster

Generated from them:

| File                          | Use                                                             | Size    |
| ----------------------------- | --------------------------------------------------------------- | ------- |
| `logo.svg`                    | in-app SVG (mirrored in `components/ui/BrandLogo.tsx`)          | vector  |
| `icon.png`                    | Linux icon, favicon                                             | 512     |
| `icon.ico`                    | Windows                                                         | 16–256  |
| `icon.icns`                   | macOS (legacy)                                                  | 16–1024 |
| `meethu.icon/Assets/ICON.png` | macOS 26 Icon Composer, full-bleed square (no corner radius)    | 1024    |
| `iconTemplate@3x.png`         | macOS menu bar, black quotes on transparent (only alpha counts) | 48      |

Render the SVG with headless Chrome, not ImageMagick: ImageMagick's SVG renderer ignores the mask that cuts the gap around the mint quote.

```sh
google-chrome --headless --screenshot=out.png --window-size=1024,1024 \
  --default-background-color=00000000 brand/meethu-icon.svg
```
