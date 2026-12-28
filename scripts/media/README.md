# `altera-docs` Media Pipeline

Deterministyczne narzędzia do tworzenia zrzutów ekranu WebP (z adnotacjami) oraz krótkich, niemych filmów instruktażowych MP4 (1920x1080, 30 fps, napisy WebVTT) na podstawie lokalnego demo Altera (`--mode demo --config PROD`).

## Wymagania jednorazowe

- `node` v24+ oraz `playwright` (`PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm i -g playwright`, jeśli Chromium z cache Playwright już istnieje).
- `python3` z `Pillow` i `numpy`.
- `ffmpeg` i `ffprobe` (`brew install ffmpeg`).
- `cwebp` (`brew install webp`) dla kompresji WebP (w razie braku skrypt używa Pillow).
- `wrangler` zalogowany do konta Cloudflare oraz ustawione zmienne środowiskowe `ALTERA_DOCS_MEDIA_ACCOUNT_ID` (lub `CLOUDFLARE_ACCOUNT_ID`) i `ALTERA_DOCS_MEDIA_BUCKET`.

## 1. Uruchomienie aplikacji demo (PROD)

```bash
# Klient firmy (Manufaktura Lipowa sp. z o.o.)
cd /path/to/altera-app
tool/agent/run.sh --web --mode demo --config PROD --demo-account owner --serve-only --out /tmp/docs-app-owner

# Biuro rachunkowe (Biuro Altera / Janusz Tomaszewski)
tool/agent/run.sh --web --mode demo --config PROD --demo-account accountant --serve-only --out /tmp/docs-app-office
```

Zawsze używaj `--config PROD`, żeby funkcje tylko BETA nie trafiły do dokumentacji klienta. Po zakończeniu pracy zatrzymaj serwer:

```bash
tool/agent/poke.sh --session /tmp/docs-app-owner stop
```

## 2. Zrzuty ekranu WebP z adnotacjami

```bash
NODE_PATH="$(npm root -g)" node scripts/media/capture_shots.mjs \
  --url http://127.0.0.1:<PORT> \
  --spec /tmp/shots-spec.json \
  --out ./images/v3
```

Specyfikacja `shots-spec.json`:

```json
{
  "persona": "owner",
  "theme": "company",
  "shots": [
    {
      "id": "sales/first-invoice-01-list",
      "route": "/c/:companyUsername/sales",
      "viewport": "desktop",
      "annotations": [
        { "find": "Nowa faktura", "badge": 1, "pad": 6 }
      ],
      "dimOutside": false
    }
  ]
}
```

- `viewport`: `"desktop"` (`1440x900` @2x -> 1440 px) albo `"mobile"` (`390x844` @2x -> 520 px).
- `theme`: `"company"` (`#0D9373`) albo `"office"` (`#6C5CE0`).
- Maksymalnie 3 numerowane odznaki (`badge`) na zrzut.
- Po wygenerowaniu zawsze obejrzyj pliki `.webp` i uruchom `python3 scripts/lint-media.py`.

## 3. Krótkie filmy instruktażowe (20-50 s)

`record_video.mjs` rejestruje bezstratne klatki PNG przez CDP `Page.startScreencast` i składa `raw.mp4` systemowym `ffmpeg`, dzięki czemu nie zależy od binarnej wersji `ffmpeg` w cache Playwrighta.

```bash
# 1. Nagranie scenariusza i osi czasu
NODE_PATH="$(npm root -g)" node scripts/media/record_video.mjs \
  --url http://127.0.0.1:<PORT> \
  --spec /tmp/video-spec.json \
  --out /tmp/docs-video-run

# 2. Montaż 1920x1080 + pasek kroków + zoom + WebVTT + poster WebP
python3 scripts/media/render_doc_video.py \
  --input /tmp/docs-video-run \
  --out /tmp/docs-video-out

# 3. Bramka QA (0 czarnych klatek, brak długich zamrożeń, faststart, <= 5 MB, contact sheet)
python3 scripts/media/verify_doc_video.py \
  --input /tmp/docs-video-out \
  --meta /tmp/docs-video-run/driver-meta.json

# 4. Publikacja na Cloudflare R2 (nie commitujemy MP4 do Git!)
./scripts/upload-docs-media.sh /tmp/docs-video-out/<id>-v1.mp4 videos/v3/<module>/<id>-v1.mp4
./scripts/upload-docs-media.sh /tmp/docs-video-out/<id>-v1-poster.webp videos/v3/<module>/<id>-v1-poster.webp
./scripts/upload-docs-media.sh /tmp/docs-video-out/<id>-v1-pl.vtt videos/v3/<module>/<id>-v1-pl.vtt
```

Obejrzyj `contact-sheet.jpg` i `*-poster.webp` przed wysłaniem na R2. W artykułach osadzaj film przez komponent `snippets/doc-video.mdx` (`DocVideo`).
