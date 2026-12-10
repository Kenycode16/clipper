FROM python:3.12-slim

RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl ffmpeg nftables util-linux \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system clipper \
    && useradd --system --gid clipper --no-create-home clipper
WORKDIR /srv/clipper
COPY vod-api/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY vod-api/auth.py vod-api/server.py vod-api/egress.nft vod-api/entrypoint.sh .
EXPOSE 8080
ENTRYPOINT ["/bin/sh", "/srv/clipper/entrypoint.sh"]
CMD ["gunicorn", "--bind", "0.0.0.0:8080", "--workers", "1", "--threads", "4", "--no-control-socket", "server:create_app()"]
