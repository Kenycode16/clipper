FROM python:3.12-slim

RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl ffmpeg nftables util-linux \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system clipper \
    && useradd --system --gid clipper --no-create-home clipper
WORKDIR /srv/clipper
COPY vod-api/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
ARG ENABLE_ASR=0
RUN if [ "$ENABLE_ASR" = 1 ]; then pip install --no-cache-dir faster-whisper==1.2.1; fi
COPY vod-api/auth.py vod-api/channels.py vod-api/chat_replay.py vod-api/clips.py vod-api/egress.py vod-api/server.py vod-api/streams.py vod-api/transcription.py vod-api/egress.nft vod-api/entrypoint.sh .
EXPOSE 8080
ENTRYPOINT ["/bin/sh", "/srv/clipper/entrypoint.sh"]
CMD ["gunicorn", "--bind", "0.0.0.0:8080", "--workers", "1", "--threads", "16", "--no-control-socket", "server:create_app()"]
