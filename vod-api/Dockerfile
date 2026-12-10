FROM python:3.12-slim

RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates ffmpeg \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /srv/clipper
COPY vod-api/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY vod-api/server.py .
EXPOSE 8080
CMD ["gunicorn", "--bind", "0.0.0.0:8080", "--workers", "1", "--threads", "4", "server:create_app()"]
