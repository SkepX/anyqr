# KERIA, a witness, and the tooling to incept one.
#
# Pinned deliberately. keri declares `lmdb>=1.4.1`, so a fresh resolve
# takes lmdb 3.0.0, which raises "environment is already open in this
# process" on every keripy command — the whole stack is unusable and the
# error says nothing about versions. 1.4.1 is the last one that works.
FROM python:3.12-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends libsodium23 curl \
 && rm -rf /var/lib/apt/lists/*

ARG KERIA_VERSION=0.4.0
RUN pip install --no-cache-dir "keria==${KERIA_VERSION}" \
 && pip install --no-cache-dir "lmdb==1.4.1"

# The KERI databases live here. They are NOT a cache: losing them loses
# the key event logs, and every attestation ever anchored against them
# becomes unverifiable. Mount a persistent, backed-up volume.
ENV KERI_HOME=/keri
VOLUME ["/keri"]
WORKDIR /keri

COPY bootstrap.py /opt/anyqr/bootstrap.py
COPY entrypoint.sh /opt/anyqr/entrypoint.sh
RUN chmod +x /opt/anyqr/entrypoint.sh

ENTRYPOINT ["/opt/anyqr/entrypoint.sh"]
