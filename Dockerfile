# Where Was This Taken? — API + website in one container (Render, Fly, or any Docker host / your Mac).
FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    UV_CACHE_DIR=/opt/uv-cache \
    UV_LINK_MODE=copy \
    PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright \
    GEO_SLEUTH_SKILL_DIR=/opt/geo-sleuth/skills/geo-sleuth \
    DATA_DIR=/tmp/wwtt

RUN apt-get update && apt-get install -y --no-install-recommends git curl ca-certificates fonts-dejavu-core libgl1 libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir uv

# The real geo-sleuth skill, pinned to a tested commit (bump GEO_SLEUTH_REF to update).
ARG GEO_SLEUTH_REF=ef9ba3a52e11871fe9349cffc26d0c785d9dd2b7
RUN git clone https://github.com/Oldcircle/geo-sleuth /opt/geo-sleuth && git -C /opt/geo-sleuth checkout $GEO_SLEUTH_REF

# Headless Chromium for the skill's own reverse image search (Baidu / Yandex).
RUN uvx playwright install --with-deps chromium

# Pre-build every script's environment and the OCR model so the first visitor doesn't wait.
RUN cd /tmp && python -c "from PIL import Image,ImageDraw;im=Image.new('RGB',(640,400),'white');ImageDraw.Draw(im).text((40,180),'Main Street 12',fill='black');im.save('w.jpg')" \
    && uv run --quiet $GEO_SLEUTH_SKILL_DIR/scripts/intake.py w.jpg --out-dir w --no-rev \
    && for s in board clues regions geo sun osm poi gazetteer tiles terrain gsv pose evidence imgprep revimg doctor; do \
         uv run --quiet $GEO_SLEUTH_SKILL_DIR/scripts/$s.py --help >/dev/null 2>&1 || true; done \
    && rm -rf /tmp/w /tmp/w.jpg

WORKDIR /app
COPY server/requirements.txt server/requirements.txt
RUN pip install --no-cache-dir -r server/requirements.txt
COPY server server
COPY web web

EXPOSE 8000
CMD ["sh", "-c", "cd server && uvicorn app:app --host 0.0.0.0 --port ${PORT:-8000} --proxy-headers --forwarded-allow-ips='*'"]
