# Control container: the collection's pinned toolchain (collection/requirements.txt and
# requirements-lint.txt) and the collections from collection/requirements.yml. Build from the repository root:
#   docker build -f container/Dockerfile -t ainova-infra:<version> .
# Base image pinned by tag and digest, recorded 2026-12-31.
FROM python:3.12.16-slim@sha256:df5f432ededef71dda688441d1e57f631b2427541ac6cce5cf65da41745d3f76

# OS packages come from the Debian release the base digest fixes: SSH client and git for
# git-sourced collections, gpg and its agent for the signing-key probes of scripts/validate.sh;
# no compilers, no shells beyond the image default.
RUN apt-get update \
    && apt-get install -y --no-install-recommends openssh-client git ca-certificates gpg gpg-agent \
    && rm -rf /var/lib/apt/lists/*

# ansible-core 2.21 is the newest line that runs on Python 3.12.
COPY collection/requirements.txt collection/requirements-lint.txt /opt/ainova-infra/
RUN pip install --no-cache-dir -r /opt/ainova-infra/requirements.txt -r /opt/ainova-infra/requirements-lint.txt

COPY collection/requirements.yml /opt/ainova-infra/requirements.yml
# Every collection, dependencies included, from its repository at a commit: the Galaxy catalog is never asked.
RUN ansible-galaxy collection install -r /opt/ainova-infra/requirements.yml -p /usr/share/ansible/collections --no-deps

# Unprivileged runtime user; the project checkout is mounted at /work.
RUN useradd --create-home --uid 1000 --shell /usr/sbin/nologin ansible
USER ansible
WORKDIR /work
ENV ANSIBLE_HOST_KEY_CHECKING=True \
    ANSIBLE_FORCE_COLOR=1

ENTRYPOINT ["ansible-playbook"]
CMD ["--version"]
