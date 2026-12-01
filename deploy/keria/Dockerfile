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
# py-lmdb 1.4.1 ships no wheel for this image, so it builds from source,
# and its bundled-liblmdb step shells out to `patch` -- which
# python:*-slim does not carry. The failure is `sh: 1: /usr/bin/patch:
# not found` from inside a pyproject hook, which names neither lmdb nor
# the real missing package, so it reads like the pin itself is broken.
#
# The toolchain is installed for the build and purged in the same layer,
# so it is not in the finished image and does not grow it.
RUN apt-get update \
 && apt-get install -y --no-install-recommends build-essential patch \
 && pip install --no-cache-dir "keria==${KERIA_VERSION}" \
 && pip install --no-cache-dir "lmdb==1.4.1" \
 && apt-get purge -y --auto-remove build-essential patch \
 && rm -rf /var/lib/apt/lists/*

# The KERI databases live here. They are NOT a cache: losing them loses
# the key event logs, and every attestation ever anchored against them
# becomes unverifiable. Mount a persistent, backed-up volume.
#
# THIS PATH IS NOT A CHOICE. keripy's Filer resolves its head directory
# to a compiled-in /usr/local/var + /keri and does not read KERI_HOME --
# that variable was set here and honoured by nothing. Mounting the
# volume anywhere else leaves db/, ks/, reg/ and mbx/ on the container's
# writable layer, where they look fine until the container is replaced
# and every key event log is gone. The volume held only witness.aid.
ENV KERI_DIR=/usr/local/var/keri
VOLUME ["/usr/local/var/keri"]
WORKDIR /usr/local/var/keri

COPY bootstrap.py /opt/anyqr/bootstrap.py
COPY entrypoint.sh /opt/anyqr/entrypoint.sh
RUN chmod +x /opt/anyqr/entrypoint.sh

ENTRYPOINT ["/opt/anyqr/entrypoint.sh"]
