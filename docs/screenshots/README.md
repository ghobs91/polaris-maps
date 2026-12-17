# README screenshots

Downsized copies of the composed App Store cards used by the gallery in the
main [README](../../README.md). The source cards live in `screenshots/out/`
(gitignored) and are built by the pipeline in
[`screenshots/`](../../screenshots/README.md).

| File                             | Screen                                             |
| -------------------------------- | -------------------------------------------------- |
| `app-store/01-live-traffic.jpg`  | Live traffic, crowd-sourced (1320×2868 → 720×1564) |
| `app-store/02-transit.jpg`       | Every mode, one trip (transit)                     |
| `app-store/03-satellite.jpg`     | Satellite imagery                                  |
| `app-store/04-street-level.jpg`  | Walk the street before you go (street-level)       |
| `app-store/05-best-route.jpg`    | The best route, right now (navigation)             |
| `app-store/06-place-details.jpg` | Rich details, without the clutter (place details)  |
| `app-store/07-offline-maps.jpg`  | Download offline maps                              |
| `app-store/08-carplay.jpg`       | CarPlay guidance (1920×720 → 960×360)              |

Regenerate from the composed cards:

```bash
for f in 01-live-traffic 02-transit 03-satellite 04-street-level \
         05-best-route 06-place-details 07-offline-maps; do
  magick "screenshots/out/$f.png" -resize 720x -strip -quality 85 \
    "docs/screenshots/app-store/$f.jpg"
done
magick screenshots/out/08-carplay.png -resize 960x -strip -quality 85 \
  docs/screenshots/app-store/08-carplay.jpg
```
